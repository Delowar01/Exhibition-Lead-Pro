# Hostinger VPS Deployment — dev.kaptnow.com

GitHub-driven deployment of the development environment to the existing
Hostinger VPS (Ubuntu 24.04, CloudPanel). This reuses the repo's self-hosting
Docker stack (`docker/`) unchanged except for VPS port publication — it is not
a second deployment system.

## 1. Architecture

```
Browser ── https://dev.kaptnow.com
              │  CloudPanel nginx (TLS, ports 80/443 — shared with the
              │  existing website; never touched by this stack)
              ▼
        http://127.0.0.1:18080         ← ONLY port this stack publishes
              │  web container (nginx: static SPA + /api proxy)
              ▼
        api container :8080            ← internal to the Docker network,
              │                          never published on the host
              ▼
        postgres container :5432       ← bundled PostgreSQL 16 (profile
                                         local-db), internal Docker network
                                         only, data in the named pgdata volume
```

- Compose files: `docker/docker-compose.yml` + `docker/compose.vps.yml`
  (override pins `web` to `127.0.0.1:18080:80` and removes the `api` port).
- Bundled PostgreSQL, Redis and the `migrate` one-shot stay behind compose
  profiles; the VPS env sets `COMPOSE_PROFILES=local-db` (bundled dev
  PostgreSQL on, Redis and everything else off), and the deploy script
  refuses to run if anything beyond `api postgres web` would start.
- VPS paths: app checkout `/opt/lead-capture-pro/app` (branch `develop`,
  deploy user `leadpro`), runtime env `/opt/lead-capture-pro/env/.env`.

## 2. Branch & deployment strategy

```
export-ready  (GitHub default branch: export baseline 283b15e + the external
   │           backup-health workflow — NOT the product source)
   └─ develop (forked at 283b15e; the product integration line: B9–B24 …)
        ├─ claude/b<nn>-<topic>  → review/tests → merge to develop
        └─ every push to develop → GitHub Actions → VPS → dev.kaptnow.com
```

- Only `develop` deploys automatically. Feature branches, `export-ready` and
  the historical `main` are never auto-deployed (workflow guard enforces it).
- The two lines have diverged (the four backup-alert commits exist only on
  `export-ready`; the product only on `develop`). Reconciling them is a later,
  owner-approved task — not done in a product batch (B24 recorded this).
- Local dev remains per `docs/LOCALHOST_DEVELOPMENT.md`; the pre-merge gate
  (full API + Playwright suites) still runs on a developer machine.

## 3. GitHub Actions flow (`.github/workflows/deploy-dev-vps.yml`)

Triggers: push to `develop`; `workflow_dispatch` (deploy step still runs only
for the `develop` ref). Sequence:

1. **verify** — pnpm 10.26.1 (from `packageManager`) on Node 24.13.0, frozen
   install, `typecheck:libs`, API/web/mobile typechecks, the mobile unit suite
   (114 tests, infra-free), API + web production builds.
   *Honest limitation:* the API integration suite and Playwright (current
   totals: `docs/LOCALHOST_DEVELOPMENT.md` §7) need a live seeded stack
   (Postgres, API on :80, Chromium, GCS for the storage subset) and are
   deliberately **not** run on the hosted runner — they are not faked, they
   remain the developer-machine pre-merge gate.
2. **deploy** — installs the SSH key from `VPS_SSH_KEY`, pins the host key
   from `VPS_KNOWN_HOSTS` (`StrictHostKeyChecking=yes`; never `=no`), then
   over SSH: fetch, detach-checkout the exact `GITHUB_SHA`, run
   `docker/scripts/deploy-vps.sh <sha> develop`.
   **Shared-VPS coordination (vps-op v3):** that whole remote command runs
   under the host coordinator as
   `VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- bash -c "…"`
   and first proves its lock with `vps-op verify lcp build`. The LCP lock, the
   host-wide build lock, build admission and the protected period (no LCP
   deploy starts 04:00–05:15 UTC) are therefore granted **before** the checkout
   moves. The fetch is bounded (5 min) and the deploy is exec'd, so a stop
   request reaches it. Exit 75 = busy, nothing changed, retry later; 64 / 70 =
   hard failure; 255 = SSH lost, outcome unknown (check before re-running).
   Job timeout 55 min, SSH keepalives. Details:
   `docs/VPS_COORDINATION_AND_HARDENING.md` §1.

Repository secrets used: `VPS_HOST`, `VPS_PORT`, `VPS_USER`,
`VPS_DEPLOY_PATH`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`. Application runtime
secrets are **never** stored in GitHub.

## 4. VPS runtime environment file

- Real file: `/opt/lead-capture-pro/env/.env` — owner `leadpro`, `chmod 600`.
- Symlink (so the existing compose reads it unchanged):
  `ln -s /opt/lead-capture-pro/env/.env /opt/lead-capture-pro/app/docker/.env`
- Template with every supported variable: `docker/.env.vps.example`
  (placeholders only). Key values: `COMPOSE_PROFILES=local-db`,
  `POSTGRES_USER`/`POSTGRES_PASSWORD`/`POSTGRES_DB` (strong generated
  password), `DATABASE_URL=postgresql://…@postgres:5432/…` (internal compose
  network, credentials matching `POSTGRES_*`), `SESSION_SECRET`,
  `APP_BASE_URL=https://dev.kaptnow.com` (the primary base-URL source in
  `config.ts` — email/reset/invite links), `TRUST_PROXY=2` (CloudPanel nginx +
  stack nginx), CORS unset (same-origin production default). **No `REPLIT_*`
  variable is set.** The one code path that does not read `APP_BASE_URL` —
  the card-share URL builder (`routes/cards.ts` `publicBaseUrl`) — derives
  its origin from `X-Forwarded-Proto` + `Host`, which arrive intact because
  the stack's nginx passes the edge value through (below).

### HTTPS protocol preservation across both proxies

TLS terminates at CloudPanel; the CloudPanel → `127.0.0.1:18080` hop is HTTP.
`docker/nginx/default.conf.template` therefore maps `X-Forwarded-Proto`:
when the incoming request already carries one (the CloudPanel hop), it is
forwarded **unchanged**; only when absent (direct self-hosting, where this
container is the first hop) does it fall back to the local `$scheme`. Header
trust stays where it belongs: the API honors forwarded headers only from the
`TRUST_PROXY=2` hops, so a client-injected value never becomes `req.ip` /
`req.protocol` on the VPS (the loopback-only binding means all traffic passes
through CloudPanel anyway).

### First-deployment proxy verification (mandatory, evidence-based)

`TRUST_PROXY=2` assumes exactly two hops (CloudPanel nginx → stack nginx).
On the **first** hosted deployment, confirm all four points with existing
surfaces — no public debug endpoint; remove anything temporary afterwards:

1. **`req.protocol` = https** — log in at `https://dev.kaptnow.com`, open
   *My Card*: the generated `publicUrl` must start `https://dev.kaptnow.com`
   (that value is built from the forwarded proto + host).
2. **Secure cookies** — in browser dev-tools (or `curl -v` against
   `/api/auth/login`), the `csp_refresh`/CSRF `Set-Cookie` headers must carry
   `Secure` and the browser must retain them (NODE_ENV=production sets the
   flag; retention over https proves end-to-end TLS routing).
3. **Real client IP** — log in from a known external connection, then check
   the recorded session/audit IP (web *Sessions* page, or
   `docker compose logs api` pino entries). It must equal your real public
   IP — not `127.0.0.1`, not a `172.x` Docker bridge address, not the VPS's
   own IP.
4. **Spoof rejection / rate-limit identity** — from outside, send
   `curl -H "X-Forwarded-For: 203.0.113.99" https://dev.kaptnow.com/api/auth/login …`
   with a wrong password once: the recorded attempt IP must still be your
   real IP, never `203.0.113.99`. Rate limiting keys off the same `req.ip`,
   so this simultaneously validates lockout/rate-limit identity.

If any check fails, count the actual hops and adjust `TRUST_PROXY` based on
that evidence (e.g. an unexpected extra internal proxy ⇒ 3), then re-verify.
- `.env` is gitignored at every depth; the deploy script hard-fails if
  `docker/.env` ever becomes git-tracked or loses `chmod 600`.

## 5. Deployment script (`docker/scripts/deploy-vps.sh`)

`bash docker/scripts/deploy-vps.sh <git-sha> [branch=develop]` — fail-fast
(`set -euo pipefail`), and in order: precondition checks (env file, perms,
untracked), fetch + verify the SHA is on `origin/<branch>`, refuse a dirty
tree, detach-checkout the exact SHA, **compose service guard** (exactly
`api postgres web` may resolve — anything else aborts), sequential
`compose build api` / `compose build web`, then the explicit safe startup
order: `compose up -d --wait --wait-timeout 120 postgres` (blocks until the
postgres healthcheck passes; a failure aborts the deploy; an already-healthy
postgres is a no-op — app deploys never rebuild/recreate it), then
`compose up -d --no-deps api web`,
then health checks through the loopback gateway with retries:

- `http://127.0.0.1:18080/healthz` — web nginx alive
- `http://127.0.0.1:18080/api/healthz` — API alive through the proxy
- `http://127.0.0.1:18080/api/readyz` — database reachable

Success records the SHA to `/opt/lead-capture-pro/env/current-deploy.sha`
(previous good → `previous-deploy.sha`) and prints concise `compose ps`.
It never prunes, never touches volumes, never runs `down -v`, and never
touches containers outside the `card-scanner-pro` compose project.

**Shared-VPS build safety:** the VPS has 2 vCPUs and hosts another live
website, so the script builds the api and web images **sequentially**
(`COMPOSE_PARALLEL_LIMIT=1` plus one `compose build` per image) — no parallel
build spikes. No runtime CPU/RAM limits are imposed on the containers today.

**Shared-VPS coordination (vps-op v3):** the script starts with the isolation
terminal's identity-hashed **vps-op guard v2** (lines 2–8; never edit them): it
runs only under a provable `vps-op lcp build` ancestor, and a manual run is
re-executed under `vps-op lcp build`. Outside the guard: SIGPIPE is ignored and
the output also goes to the private host log `$STATE_DIR/deploy.log` (600,
rotated at 5 MiB), so a dropped SSH session no longer cuts a deploy or its
rollback in half; git fetch and every compose step are bounded with `timeout`
(fetch 5 min, config/ps/logs 1, api build 15, web 10, checks 3, up 5); a stop
request from the coordinator is forwarded to the running step, and a stopped run
ends within the step's kill bound plus about 5 s. Failures before
any build restore HEAD only; failures from the builds on, and failed health
checks, take the automatic rollback; a stop before the stack stage restores
HEAD, a stop during it leaves HEAD at the new commit and says so. Every
unsuccessful run ends with a final-state line (HEAD vs `current-deploy.sha`; it
says when the stack state is unknown and gives read-only checks). A
pre-start check refuses an image whose app user does not own `/data/objects`.
`docs/VPS_COORDINATION_AND_HARDENING.md` §1.

## 6. Rollback

A failed health check exits non-zero (the Actions run turns red — a failed
deployment can never look green) and automatically attempts one rollback to
the previous known-good SHA (`NO_AUTO_ROLLBACK=1` disables). Manual rollback
is one command:

```bash
bash docker/scripts/deploy-vps.sh "$(cat /opt/lead-capture-pro/env/previous-deploy.sha)" develop
```

With the coordinator integration: the manual command
is coordinated by the guard (exit 75 = busy, retry later); cancelling an Actions
run does **not** stop a deploy already running on the host — read
`$STATE_DIR/deploy.log` for its outcome; and **before anyone reinstalls the
coordinator's v2 rollback copy, LCP deploys must be frozen or the guard
reverted** (guard v2 has no re-entry breaker on v2 —
`docs/VPS_COORDINATION_AND_HARDENING.md` §1 V.8).

## 7. Bundled PostgreSQL development database

The repo's existing `postgres:16-alpine` compose service (profile `local-db`)
**is** the development database — no external provider, no CloudPanel MySQL,
no PostgreSQL installed directly on Ubuntu, no second database architecture.

- **Network:** internal Docker network only. `compose.vps.yml` removes the
  base file's host port publication, so there is no `0.0.0.0:5432` and no
  host-side 5432 at all; the API connects as `postgres:5432`.
- **Persistence:** data lives in the existing named volume (`pgdata`,
  project-scoped as `card-scanner-pro_pgdata`) and survives container
  restarts, image rebuilds, normal deployments and compose updates. The
  deploy script never runs `down -v`, never prunes, never touches volumes.
- **Credentials:** `POSTGRES_USER` / `POSTGRES_PASSWORD` (strong, generated)
  / `POSTGRES_DB` in the VPS env file only, mirrored exactly in
  `DATABASE_URL` — development data only, never production/customer data.
  **Initialization-only behavior:** the official PostgreSQL image applies
  these three values only when the database volume is **first created**.
  Changing them later does **not** modify an already-initialized database
  (the API would simply fail to authenticate). Treat them as stable
  deployment credentials unless a deliberate credential-rotation procedure
  (`ALTER ROLE … PASSWORD` inside the container, then update the env file)
  is performed.

### First database initialization (explicit approval required)

Before the **first** schema synchronization, on the VPS:

1. Confirm the target: `docker compose -f docker-compose.yml -f compose.vps.yml exec -T postgres sh -c 'echo "$POSTGRES_DB"'`
   must print the new development database name.
2. Confirm it is empty / brand-new (no production or customer data):
   `… exec -T postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB" -tAc "select count(*) from pg_tables where schemaname='"'"'public'"'"'"'` → `0`.
3. Get explicit owner approval, then run the project's existing one-shot:
   `docker compose -f docker-compose.yml -f compose.vps.yml --profile migrate run --rm migrate`
   (the containerized `pnpm --filter @workspace/db run push`).
4. Seed as desired (`seed-demo`; the API/e2e suites additionally expect the
   four verification tenants of `docs/LOCALHOST_DEVELOPMENT.md` §4 if suites
   are ever pointed at this DB).

Not run during infrastructure preparation.

### Backups (`docker/scripts/backup-postgres.sh`)

`bash docker/scripts/backup-postgres.sh` (as `leadpro`) dumps the database
with `pg_dump` **inside** the postgres container (local socket as
`POSTGRES_USER` — the password is never read or printed), gzips it to a unique
temporary file in `/opt/lead-capture-pro/backups/postgres/`, verifies it
(`gzip -t`, size floor, dump header and completion marker) and only then
publishes `leadcapture-<UTC stamp>.sql.gz` (mode 600, directory 700, outside
the database volume) together with a `.sha256` sidecar. A lock allows one run
at a time (a second run exits 75), a failed run removes only its own temporary
file and never prunes, and retention (`KEEP`, default 7) runs only after the
new file is verified. `docker/scripts/backup-check.sh` reports whether the
newest backup is fresh and intact (the post-run checks pass
`BACKUP_MAX_AGE_HOURS=4` so a missed nightly run is caught the same morning;
the 26 h default is the general-purpose meaning).

The daily schedule **is installed and verified**: the two crontab lines
(03:15 UTC backup with `KEEP=14`, 03:45 UTC check with
`BACKUP_MAX_AGE_HOURS=4`) were installed and verified by the G-6 activation run
on 2026-09-22 (Actions run 35748260340 on `ops/b23-g6-activation`: post-deploy
verification, first hardened backup, isolated restore, cron install + verify,
all passed) and the first scheduled cycle was verified read-only on 2026-09-27
(run 36306438328, `FIRST_CYCLE=PASS` for `leadcapture-20260927-031501.sql.gz`).
The external slot-aware health alert (`backup-health-alert.yml`, on the
`export-ready` default branch) runs daily; its activation/rollback procedure,
the restore procedures and the off-host status are in
`docs/BACKUP_AND_RECOVERY.md`.

> **Interim limitation.** Current scheduled PostgreSQL backups and integrity monitoring protect against several database and operational failures, but they do not protect against complete loss of the application VPS or a Hostinger account/provider-wide failure.
> B23 G-6D Hostinger off-host backup: CODE COMPLETE — ACTIVATION DEFERRED BY OWNER. The off-host deferral is not a blocker for product development, testing, B24, B25, or later feature batches.
> Product object files currently use Google Cloud Storage and have no independently verified project-controlled recovery copy. Hostinger-managed VPS snapshots: Optional owner verification during development; not a substitute for the deferred off-host recovery design.

### Audit-log retention — operator contract (B24)

- `audit_logs` has **no application delete route** and no cascade; through the
  product APIs it is append-only (`auditMutations`, `writeAudit`).
- The **only** mechanism that removes audit rows is the recurring
  `maintenance` job inside the api container (`JOBS_MAINTENANCE_INTERVAL_MS`,
  default every 6 h), and only when `JOBS_AUDIT_RETENTION_DAYS` is explicitly
  set to a positive number of days. The default `0` disables deletion
  entirely. This is an operational retention control, not a tenant-facing
  mutation; no endpoint exposes it.
- The hosted stack runs with the default: every maintenance summary logged
  since the G-6 activation reports `oldAuditLogs: 0` (run 36306438328).
- Verify the configured value without printing any secret:
  `grep -c '^JOBS_AUDIT_RETENTION_DAYS=' /opt/lead-capture-pro/env/.env`
  (`0` = unset → default 0, never delete) or, inside the running container,
  `docker compose -f docker-compose.yml -f compose.vps.yml exec -T api sh -c 'echo "${JOBS_AUDIT_RETENTION_DAYS:-unset (default 0 = never delete)}"'`.
  Changing the value is an owner-approved operational change.

### Restore procedure (disaster-recovery PLAN — never rehearsed on the running stack)

> This in-place procedure has not been exercised against the live database.
> Until a separately approved drill has run it, treat it as a plan, not a
> verified command. What is verified is the restore of every dump to date into
> a disposable, network-less container (`docs/BACKUP_AND_RECOVERY.md` §4.1).


```bash
cd /opt/lead-capture-pro/app/docker
# stop the API so nothing writes during restore (web can stay up; postgres stays up)
docker compose -f docker-compose.yml -f compose.vps.yml stop api
# restore INTO the existing database from a chosen backup
gunzip -c /opt/lead-capture-pro/backups/postgres/leadcapture-<timestamp>.sql.gz \
  | docker compose -f docker-compose.yml -f compose.vps.yml exec -T postgres \
      sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker compose -f docker-compose.yml -f compose.vps.yml start api
curl -fsS http://127.0.0.1:18080/api/readyz   # verify
```

For a clean-slate restore (drop + recreate the database first), do it
deliberately inside the container with `dropdb`/`createdb` as
`POSTGRES_USER` before piping the dump — never by deleting the volume. The
dumps name that role as owner, so the restore must run where it exists; a
rehearsal into a disposable container (`docs/BACKUP_AND_RECOVERY.md` §4.1)
creates the role first. Both restore proofs to date (F0 and F2 dumps) used
that disposable-container method.

## 8. GCS development bucket (hosted driver until the B25 activation)

> **B25 Phase 1 (2026-10-02, local only).** The provider-neutral object-storage
> boundary and the encrypted filesystem driver are implemented and verified
> locally (`docs/B25_OBJECT_STORAGE.md`); **nothing on this VPS changed**. The
> compose files pass every `OBJECT_STORAGE_*` variable through **empty**, so a
> deploy of the B25 code keeps this Google Cloud configuration as the hosted
> driver (transition mode 1 — no change to reads or writes). The private volume
> (`objectdata` / `/data/objects`, app uid, mode 700), the commented host bind
> mount in `compose.vps.yml`, the env-file placeholders in `.env.vps.example`
> and the 30 MiB nginx `/api/` body limit are **prepared for review**. Hosted
> activation (volume, key with an owner-held offline recovery copy, strict
> mirror, copy + verify, fallback disable, then credential and dependency
> removal) is a separate, owner-approved task; the CloudPanel edge body-size
> limit must be checked at that time. Until then the section below stays the
> operative hosted contract.

The VPS uses **standard Google service-account JSON auth** against a
**dedicated, private development bucket** (no production bucket, no public
bucket, no second storage implementation):

- **Credential:** a development service-account JSON key stored **outside
  Git** on the VPS only, at `/opt/lead-capture-pro/env/gcs-service-account.json`,
  mounted **read-only into the api container only** (`compose.vps.yml` →
  `/secrets/gcs-service-account.json:ro`; never mounted into web or postgres).
- **Permission model (non-root container, no world-readable key):** the
  runtime image runs as the non-root `app` user, and a direct bind mount
  preserves host permissions, so:
  - `/opt/lead-capture-pro/env/` directory stays `700`;
  - `/opt/lead-capture-pro/env/.env` stays `600`;
  - the GCS JSON is **`leadpro:leadpro`, mode `640`** (not 600 — the
    container user is not leadpro and must read via the group bit);
  - `GCS_CREDENTIAL_GID` in the VPS env file is **leadpro's numeric primary
    gid** (`id -g leadpro`), and `compose.vps.yml` grants it as a
    supplemental group (`group_add`) to the **api service alone** — web and
    postgres receive neither the mount nor the group. The value is required
    at deploy time and never hardcoded in Git.
  - The deploy script fail-fasts before touching the running stack by
    verifying, in a one-off api container, that the key is readable
    (`test -r` only — nothing about the credential is printed).
- **Auth mode:** `OBJECT_STORAGE_AUTH=google` +
  `GOOGLE_APPLICATION_CREDENTIALS=/secrets/gcs-service-account.json` in the
  VPS env file, plus `DEFAULT_OBJECT_STORAGE_BUCKET_ID`,
  `PUBLIC_OBJECT_SEARCH_PATHS` (`/<bucket>/public`) and `PRIVATE_OBJECT_DIR`
  (`/<bucket>/.private`) — see `docker/.env.vps.example` for the exact
  contract (generic placeholders; the real bucket name lives only in the
  VPS-only env file).
- **IAM (least privilege):** grant **only** `roles/storage.objectAdmin`
  **scoped to the development bucket** — the application creates, reads,
  overwrites and deletes objects (card images, document versions, export
  artifacts), so per-bucket object CRUD is the entire requirement. No
  project-wide roles, no bucket-admin role. With a local private-key JSON
  credential the storage SDK signs V4 URLs **locally**, so
  `iam.serviceAccounts.signBlob` / `roles/iam.serviceAccountTokenCreator`
  is **not required and must not be granted** (those exist only for keyless
  ADC/impersonation setups, which this deployment does not use).
- **Result:** `readyz` reports storage `ok`; the storage-gated subset of the
  API suite turns green and the run reaches the fully green total
  (`docs/LOCALHOST_DEVELOPMENT.md` §7) — storage failures are fixed by
  configuration, never by skipping tests. Locally the B25 filesystem driver
  already replaces this bucket for every test; on the VPS the Google Cloud
  dependency is replaced only by the owner-approved B25 hosted phases.

## 9. CloudPanel reverse proxy (manual, after approval)

Do not modify the existing website or its vhost. In CloudPanel:

1. **Add site** → type **Reverse Proxy**. Domain: `dev.kaptnow.com`.
   Reverse-proxy URL: `http://127.0.0.1:18080`.
2. Issue the SSL certificate (CloudPanel → the site → SSL/TLS → New
   Let's Encrypt Certificate) once DNS resolves.
3. Headers: CloudPanel's reverse-proxy template already sends `Host`,
   `X-Forwarded-For` and `X-Forwarded-Proto`; nothing extra is required. The
   app does not use WebSockets in production (Vite HMR is dev-only), so no
   WebSocket upgrade config is needed.
4. Verify: `curl -I https://dev.kaptnow.com/healthz` → `200 ok`, then
   `https://dev.kaptnow.com/api/healthz` and `/api/readyz`, then the login
   page in a browser.

## 10. DNS (manual)

Add exactly one record — do not touch `@`, `www`, or any other record:

| Type | Host | Value | TTL |
|---|---|---|---|
| A | `dev` | `187.127.163.196` | default |

## 11. Existing-website safety rules (permanent)

- This stack publishes **only** `127.0.0.1:18080`. Never bind 80/443/8443,
  never use 18000, never `0.0.0.0:18080`. The api and postgres services are
  never published on the host at all (internal Docker network only — no
  host-side 5432).
- Never modify CloudPanel global config, the existing site's vhost, MySQL,
  the VPS Redis, or `elite-marcom.service`; never stop nginx; never restart
  CloudPanel without explicit approval.
- Never run `docker system prune`, `docker volume prune`, or
  `docker compose down -v`; never touch other projects' containers,
  networks, volumes or firewall rules.

## 12. First-deployment checklist (manual steps that remain)

1. Approve + merge this infrastructure branch; create `develop` from the
   approved baseline (maintainer action).
2. On the VPS as `leadpro`: create `/opt/lead-capture-pro/env/.env` from
   `docker/.env.vps.example` (real values, `chmod 600`) + the `docker/.env`
   symlink.
3. First deploy brings up the bundled postgres service; verify it is the
   fresh empty development database, get approval, and run the first schema
   sync + seeding (§7). Set up the backup cron (§7) when ready.
4. Add the DNS record (§10); create the CloudPanel reverse-proxy site + SSL
   (§9).
5. Push to `develop` (or run the workflow manually) and watch the Actions
   log; verify `https://dev.kaptnow.com/api/readyz`.
6. Run the first-deployment proxy verification (§4) and adjust `TRUST_PROXY`
   only if the evidence demands it.
