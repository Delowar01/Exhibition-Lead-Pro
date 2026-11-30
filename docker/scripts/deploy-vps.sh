#!/bin/bash
# --- vps-op guard v2 (isolation) ---
VPS_OP_PROJECT=lcp VPS_OP_KIND=build
if /usr/local/sbin/vps-op verify "$VPS_OP_PROJECT" "$VPS_OP_KIND" 2>/dev/null; then :
elif [ -n "${VPS_OP_BYPASS:-}" ]; then /usr/local/sbin/vps-op emergency check "$VPS_OP_PROJECT" "${0##*/}" || exit 64
elif { [ -r "$0" ] && [ -x /usr/local/sbin/vps-op ]; }; then exec /usr/local/sbin/vps-op "$VPS_OP_PROJECT" "$VPS_OP_KIND" -- /bin/bash "$0" "$@"
else echo "vps-op guard: run ${0##*/} from a file on the server, or wrap it: vps-op $VPS_OP_PROJECT $VPS_OP_KIND -- bash -s" >&2; exit 64; fi
# --- end vps-op guard v2 ---
# =============================================================================
# Card Scanner Pro — Hostinger VPS deployment (dev.kaptnow.com)
# =============================================================================
# Deploys ONE exact git commit of the existing Docker stack (api + web only,
# published solely on 127.0.0.1:18080) and health-checks the result. Invoked by
# .github/workflows/deploy-dev-vps.yml over SSH as the `leadpro` user, or
# manually on the VPS:
#
#     bash docker/scripts/deploy-vps.sh <git-sha> [branch]
#
# Rollback = deploy the previous known-good SHA (recorded in $STATE_DIR):
#
#     bash docker/scripts/deploy-vps.sh "$(cat /opt/lead-capture-pro/env/previous-deploy.sha)" develop
#
# Safety: never starts bundled postgres/redis, never prunes, never touches
# volumes or any resource outside the card-scanner-pro compose project.
#
# Shared-VPS coordination: the vps-op guard v2 block above (supplied by the
# isolation terminal, identity-hashed — never edit it) lets this script run
# only under a provable `vps-op lcp build` ancestor; otherwise it re-runs the
# script under `vps-op lcp build`. The CI workflow wraps the whole SSH command
# (fetch + checkout + this script) in `vps-op lcp build`, so every refusal
# (75 busy / admission / protected period, 64, 70) happens before anything
# changes. docs/VPS_COORDINATION_AND_HARDENING.md, "Coordinator v3".
# =============================================================================
set -euo pipefail

SHA="${1:?usage: deploy-vps.sh <git-sha> [branch]}"
BRANCH="${2:-develop}"
APP_DIR="${DEPLOY_PATH:-/opt/lead-capture-pro/app}"
STATE_DIR="${STATE_DIR:-/opt/lead-capture-pro/env}"
ENV_FILE="$STATE_DIR/.env"
HEALTH_URL="http://127.0.0.1:18080"
HEALTH_TIMEOUT_S="${HEALTH_TIMEOUT_S:-150}"

# ── Survive a lost SSH session (review F-12) ────────────────────────────────
# CI runs this over a non-PTY SSH session. When that session drops (job
# timeout, cancelled run, idle network), nothing signals this script, but its
# next write to the dead channel would kill it with SIGPIPE — possibly in the
# middle of `compose up`, or before the automatic rollback. So SIGPIPE is
# ignored for the whole run, and the output also goes to a private host log
# written by `tee -p`, which keeps writing the file when its stdout is gone.
# The body then always completes its own success or rollback path. The log
# holds this script's output only (the same text the CI log shows: SHAs,
# build output, compose status) — never the env file. Mode 600 under the
# state directory; rotated at 5 MiB (one previous file kept).
DEPLOY_LOG="$STATE_DIR/deploy.log"
trap '' PIPE
if [ -d "$STATE_DIR" ] && [ ! -L "$DEPLOY_LOG" ]; then
  if [ -f "$DEPLOY_LOG" ] && [ "$(stat -c %s "$DEPLOY_LOG")" -gt 5242880 ]; then mv -f "$DEPLOY_LOG" "$DEPLOY_LOG.1"; fi
  ( umask 077; : >> "$DEPLOY_LOG" ) && chmod 600 "$DEPLOY_LOG"
  exec > >(tee -p -a "$DEPLOY_LOG") 2>&1
  TEE_PID=$!
  # Let tee drain before the coordinator ends the operation.
  trap 'exec 1>&- 2>&-; wait "$TEE_PID" 2>/dev/null || true' EXIT
fi
echo "[deploy] $(date -u +%FT%TZ) start $SHA ($BRANCH)"

# ── Bounded steps (review F-09) ─────────────────────────────────────────────
# Under vps-op the whole run holds the HOST-WIDE build lock, and running
# builds are never terminated by the coordinator: a hung step would block
# every project's builds. Each compose step is bounded with `timeout`
# (TERM, then KILL 60 s later); a timeout is a step failure and goes the
# failure path below (back to the previous known-good commit). Bounds are
# about 3× the longest expected step: a whole hosted deploy takes 3–4.5 min
# (runs 24–26), dominated by the two builds; a cold-cache api build
# (lockfile change, full pnpm install) is the slowest case.
T_BUILD_API="${DEPLOY_TIMEOUT_BUILD_API:-15m}"
T_BUILD_WEB="${DEPLOY_TIMEOUT_BUILD_WEB:-10m}"
T_RUN="${DEPLOY_TIMEOUT_RUN:-3m}"
T_UP="${DEPLOY_TIMEOUT_UP:-5m}"
T_KILL="${DEPLOY_TIMEOUT_KILL_AFTER:-60s}"

log()  { echo "[deploy] $*"; }
fail() { echo "[deploy] ERROR: $*" >&2; exit 1; }

# Least privilege: once the host provides the root-owned, allow-listed wrapper
# (ops/host/lcp-compose, through one sudoers rule) and this account is no longer
# in the docker group, every compose call goes through it; otherwise unchanged.
LCP_COMPOSE_WRAPPER="${LCP_COMPOSE_WRAPPER:-/usr/local/sbin/lcp-compose}"
if [ -x "$LCP_COMPOSE_WRAPPER" ] && ! id -Gn 2>/dev/null | tr ' ' '\n' | grep -qx docker; then
  COMPOSE=(sudo -n "$LCP_COMPOSE_WRAPPER")
else
  COMPOSE=(docker compose -f docker-compose.yml -f compose.vps.yml)
fi
compose() { "${COMPOSE[@]}" "$@"; }
# bcompose <bound> <compose args…>: the compose step, bounded; 124 = timed out.
bcompose() { local b="$1"; shift; timeout --kill-after="$T_KILL" "$b" "${COMPOSE[@]}" "$@"; }

# ── 1. Preconditions ─────────────────────────────────────────────────────────
[ -d "$APP_DIR/.git" ] || fail "$APP_DIR is not a git checkout"
cd "$APP_DIR"

[ -f "$ENV_FILE" ] || fail "runtime env file missing: $ENV_FILE"
perms="$(stat -c '%a' "$ENV_FILE")"
[ "$perms" = "600" ] || fail "$ENV_FILE must be chmod 600 (is $perms)"
[ -e docker/.env ] || fail "docker/.env missing — create the symlink: ln -s $ENV_FILE $APP_DIR/docker/.env"
# The env file must never be tracked by git.
if git ls-files --error-unmatch docker/.env >/dev/null 2>&1; then
  fail "docker/.env is tracked by git — remove it from the index before deploying"
fi

# ── 2. Git: fetch, verify, pin the exact commit ─────────────────────────────
log "fetching origin/$BRANCH"
# Explicit refspec: a bare `git fetch origin <branch>` only writes FETCH_HEAD
# and does NOT update refs/remotes/origin/<branch> in every checkout layout,
# which broke the ancestry check on the first manual deployment. This form
# always creates/updates the remote-tracking ref the guard below verifies.
git fetch --quiet origin "refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"

git cat-file -e "${SHA}^{commit}" 2>/dev/null || fail "commit $SHA not found after fetch"
git merge-base --is-ancestor "$SHA" "origin/$BRANCH" \
  || fail "commit $SHA is not on origin/$BRANCH — refusing to deploy"

dirty="$(git status --porcelain)"
[ -z "$dirty" ] || fail "working tree is unexpectedly dirty:\n$dirty"

PREV_GOOD=""
[ -f "$STATE_DIR/current-deploy.sha" ] && PREV_GOOD="$(cat "$STATE_DIR/current-deploy.sha")"

log "checking out $SHA (previous known-good: ${PREV_GOOD:-none})"
git -c advice.detachedHead=false checkout --quiet --detach "$SHA"

# ── Failure path (one place for every failure after the checkout) ──────────
# STAGE says how far the run got: "checkout" (only HEAD moved), "images"
# (at least one image was rebuilt: the :latest tags may point at the new
# commit), "stack" (containers were (re)started). Before the stack was
# touched the running containers are still the previous ones. In every case
# the host is brought back to the previous known-good commit: HEAD only for
# "checkout"; otherwise the existing rollback (rebuild the previous images,
# restart api/web, health) — so HEAD = current-deploy.sha and the :latest tags
# match the running containers again. NO_AUTO_ROLLBACK=1 keeps the old
# behaviour (nothing undone, for inspection). Always exits non-zero.
STAGE=checkout
check_health() {
  curl -fsS --max-time 5 "$HEALTH_URL/healthz"      >/dev/null \
  && curl -fsS --max-time 5 "$HEALTH_URL/api/healthz" >/dev/null \
  && curl -fsS --max-time 5 "$HEALTH_URL/api/readyz"  >/dev/null
}

wait_healthy() {
  local waited=0
  until check_health; do
    waited=$((waited + 5))
    [ "$waited" -ge "$HEALTH_TIMEOUT_S" ] && return 1
    sleep 5
  done
  return 0
}

step_failed() {  # <description> <exit status>
  if [ "$2" = 124 ] || [ "$2" = 137 ]; then echo "[deploy] ERROR: $1 TIMED OUT (bounded step, status $2)" >&2
  else echo "[deploy] ERROR: $1 failed (status $2)" >&2; fi
}

deploy_failed() {  # <reason>
  trap - ERR
  echo "[deploy] ERROR: deployment of $SHA FAILED at stage '$STAGE': $1" >&2
  if [ "$STAGE" = stack ]; then
    compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}' >&2 || true
    compose logs --tail 25 api web >&2 || true
  fi
  if [ "${NO_AUTO_ROLLBACK:-0}" = "1" ]; then
    echo "[deploy] NO_AUTO_ROLLBACK=1 — nothing undone (HEAD stays at $SHA) — manual intervention required" >&2
    exit 1
  fi
  if [ -z "$PREV_GOOD" ] || [ "$PREV_GOOD" = "$SHA" ]; then
    echo "[deploy] no previous known-good commit recorded — manual intervention required" >&2
    echo "[deploy] manual rollback: bash docker/scripts/deploy-vps.sh <known-good-sha> $BRANCH" >&2
    exit 1
  fi
  cd "$APP_DIR"
  git -c advice.detachedHead=false checkout --quiet --detach "$PREV_GOOD"
  if [ "$STAGE" = checkout ]; then
    echo "[deploy] nothing was built or started: checkout restored to $PREV_GOOD (running stack unchanged) — deployment of $SHA still FAILED" >&2
    exit 1
  fi
  echo "[deploy] attempting rollback to previous known-good $PREV_GOOD" >&2
  cd docker
  # Rollback rebuilds/restarts ONLY the application (api/web) at the previous
  # SHA. The same postgres container and pgdata volume are kept — database
  # contents are never reset, restored, or rolled back automatically.
  local rc=0
  bcompose "$T_BUILD_API" build api >&2 || { rc=$?; step_failed "rollback: build api" "$rc"; }
  [ "$rc" = 0 ] && { bcompose "$T_BUILD_WEB" build web >&2 || { rc=$?; step_failed "rollback: build web" "$rc"; }; }
  [ "$rc" = 0 ] && { bcompose "$T_UP" up -d --wait --wait-timeout 120 postgres >&2 || { rc=$?; step_failed "rollback: postgres up" "$rc"; }; }
  [ "$rc" = 0 ] && { bcompose "$T_UP" up -d --no-deps api web >&2 || { rc=$?; step_failed "rollback: api/web up" "$rc"; }; }
  if [ "$rc" = 0 ] && wait_healthy; then
    echo "[deploy] rollback to $PREV_GOOD is healthy — deployment of $SHA still FAILED" >&2
  else
    echo "[deploy] rollback to $PREV_GOOD ALSO failed or unhealthy — manual intervention required" >&2
  fi
  exit 1
}

# ── 3. Compose safety guard: only api + postgres + web may resolve ──────────
# postgres is the bundled development database (profile local-db, internal
# network only, data in the named pgdata volume — never deleted by this
# script). Redis and every other optional service must not resolve.
cd docker
services="$(compose config --services | sort | tr '\n' ' ' | sed 's/ $//')" || deploy_failed "compose config failed"
[ "$services" = "api postgres web" ] \
  || deploy_failed "compose would start unexpected services: '$services' (expected 'api postgres web' — check COMPOSE_PROFILES=local-db in $ENV_FILE)"

# ── 4. Build + start (api and web only, never postgres/redis) ───────────────
# Sequential builds: the VPS has 2 vCPUs and hosts another live website, so
# never build both images in parallel (no CPU/RAM spike).
export COMPOSE_PARALLEL_LIMIT=1
rc=0
STAGE=images
log "building api image for $SHA"
bcompose "$T_BUILD_API" build api || { rc=$?; step_failed "build api" "$rc"; deploy_failed "api image build"; }
log "building web image for $SHA"
bcompose "$T_BUILD_WEB" build web || { rc=$?; step_failed "build web" "$rc"; deploy_failed "web image build"; }
# Fail fast on GCS credential readability BEFORE touching the running stack:
# a one-off api container (fully merged config: ro bind mount + group_add,
# no dependencies, entrypoint overridden) must be able to read the key as the
# non-root app user. Prints nothing about the credential itself.
log "verifying GCS credential is readable inside the api container"
bcompose "$T_RUN" run --rm --no-deps --entrypoint "" api \
  sh -c 'test -r "$GOOGLE_APPLICATION_CREDENTIALS"' \
  || { rc=$?; step_failed "GCS credential check" "$rc"; deploy_failed "GCS credential not readable by the api container — check owner leadpro:leadpro, mode 640, and GCS_CREDENTIAL_GID (leadpro's numeric primary gid) in $ENV_FILE"; }
# Fail fast on object-volume ownership BEFORE touching the running stack: the
# new image's app user must own and be able to write the object root. A uid
# change of the image (Dockerfile.api APP_UID / APP_GID) therefore stops here —
# with the running api untouched — until the one-time ownership migration of
# the volume (docker/scripts/migrate-object-ownership.sh) has been performed.
log "verifying the object volume is owned and writable by the api image's app user"
bcompose "$T_RUN" run --rm --no-deps --entrypoint "" api \
  sh -c 'test -d /data/objects && test -O /data/objects && test -w /data/objects' \
  || { rc=$?; step_failed "object volume ownership check" "$rc"; deploy_failed "object root /data/objects is not owned/writable by the api image's app user — run the ownership migration first (docker/scripts/migrate-object-ownership.sh)"; }

# Explicit safe startup order: bring postgres up FIRST and block until its
# healthcheck passes (--wait exits non-zero on failure, aborting the deploy).
# An already-running healthy postgres is a no-op — app deployments never
# rebuild/recreate the postgres container and never touch the pgdata volume.
STAGE=stack
log "ensuring postgres is up and healthy"
bcompose "$T_UP" up -d --wait --wait-timeout 120 postgres || { rc=$?; step_failed "postgres up" "$rc"; deploy_failed "postgres did not become healthy"; }
log "starting api + web"
bcompose "$T_UP" up -d --no-deps api web || { rc=$?; step_failed "api/web up" "$rc"; deploy_failed "api/web did not start"; }

# ── 5. Health checks through the loopback gateway ───────────────────────────
if wait_healthy; then
  mkdir -p "$STATE_DIR"
  [ -n "$PREV_GOOD" ] && echo "$PREV_GOOD" > "$STATE_DIR/previous-deploy.sha"
  echo "$SHA" > "$STATE_DIR/current-deploy.sha"
  log "health checks passed (healthz, api/healthz, api/readyz)"
  compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
  log "deployed $SHA successfully"
  exit 0
fi

# ── 6. Failure path: report, attempt one rollback, still exit non-zero ──────
echo "[deploy] ERROR: health checks FAILED for $SHA" >&2
deploy_failed "health checks failed"
