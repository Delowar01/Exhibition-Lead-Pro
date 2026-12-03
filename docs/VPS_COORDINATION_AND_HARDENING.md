# Lead Capture Pro — shared-VPS coordination (vps-op v3) and LCP privilege hardening

Scope: the coordinator integration (§1) is live from the first deploy of a commit that contains it (vps-op v3 is
installed on the host). Everything else here (the compose wrapper, the uid change, the role split, the container
limits, the key split) is an owner-approved later step. The host checks listed here are owner / infrastructure
work; none of them had been run when this was written (1 Dec 2026). The vps-op binary, its
source, the v2/v1 rollback copies and the staged automation gate were not available: coordinator behaviour is
taken from the integration contract and tested with a clearly labelled test double.

Contents: §1 coordinator v3 integration · §2 least-privilege deploy account · §3 to §5 held-back plans
(follow-up branch) · §6 host information still needed · §7 contradictions found.

## 1. Coordinator v3 integration

*30 Nov 2026. Replaces the assumed-contract design of the earlier, unmerged branch `claude/rel2-vps-integration`
(lease adapter `lcp-coord.sh`, forced-command `lcp-gate`); none of that is on this branch.*

### V.0 Basis, limits of the evidence, status

* **Authoritative input:** the integration contract (outside Git) `rel2/contract/LCP_VPS_OP_V3_INTEGRATION_CONTRACT_20261130.md`
  (sha256 `c1fe97d8df0d8a93c05b3efe03ccf61713d27a9a9a19c5eb41ed43750955dd20`, re-checked) and the guard block
  `rel2/contract/guard-v2-block.txt`. Its identity hash (the block without the `VPS_OP_PROJECT=` line), computed
  with the contract's own method, is `0fcab6f9e16474a9896e0906acb45e98f4f168ff0b98a4206c742651a32b7347`.
* **Independent review** `rel2/R/R-VPS-OP-V3-INDEPENDENT-REVIEW.md`: each finding was checked against the files it
  cites, not taken on trust. The outcome per finding is in V.11.
* **Not available here:**
  - the vps-op v3 binary or its source (installed sha256 `5a464b49…bf5e`);
  - the v2 and v1 rollback copies;
  - the staged `vps-op-gate` (sha256 `8162b4aa…c6c5`).
  Everything said below about the coordinator's behaviour is taken from the contract text. Every coordinator
  behaviour in the tests comes from a **test double written from the contract**
  (`docker/scripts/test/vps-op-double/vps-op`, labelled as such in its header and in every test summary line),
  never from the real coordinator. Nothing was run on the VPS, nothing was pushed, nothing was deployed.
* **Activation:** the guard and the CI wrapping are live on the first deploy of a commit that contains them. The
  host acceptance tests (V.9) come first.

### V.1 What the integration changes

| File | Change |
| --- | --- |
| `docker/scripts/deploy-vps.sh` | guard v2 (lines 2–8, identity-hashed); host log; bounded steps; stop forwarding; one failure path; HEAD restore before the stack stage; final-state line; object-volume ownership pre-check |
| `.github/workflows/deploy-dev-vps.yml` | the whole remote command under `vps-op lcp build`; `verify`; bounded fetch; exec'd deploy; 55-min job; keepalives; explicit exit-code messages; static checks in the verify job |
| `docker/scripts/backup-postgres.sh` | unchanged behaviour; the compose wrapper indirection only (inert, §2) |
| `ops/host/lcp-compose` | allow-listed compose wrapper, **inert template, not to be installed** before the key-split / docker-group phase (§2) |
| `docker/scripts/test/…` | static checks + mutation tests (CI), the test double and the acceptance suite (local, root) |

The design history (the earlier assumed-contract round, the independent review, the diff review, the commit
lists) lives in the workstream's record, outside Git.

### V.3 Item 1: guard v2 in `deploy-vps.sh`

* **Lines 2 to 8** are the supplied block, byte-identical (identity `0fcab6f9…`). **Line 3** is
  `VPS_OP_PROJECT=lcp VPS_OP_KIND=build`. Line 1 is `#!/bin/bash`. Nothing precedes the guard, and
  `set -euo pipefail` comes after it (line 34).
* `VPS_OP_BYPASS` appears only inside the hashed block (it is the guard's own refusal branch). It appears nowhere
  else in the repository, the workflows or the kit (static check S4).
* The assumed `lcp-coord` contract is removed entirely. This branch has no lease calls, no `coordinator.conf`
  and no host deploy lock.
* **Inside the build lock**, re-verified with the double:
  - success: G1, W1;
  - the automatic rollback, as one coordinated operation (4 builds, one journal start, `end rc=1`): G15;
  - the ownership pre-start check refusing before any `up`: G17;
  - every bounded-step failure: F1 to F5;
  - the light→build upgrade: G13;
  - an outer LCP build, where the body runs directly: G12.
* The script's own lock is unchanged: `deploy-vps.sh` has none. The backup's `flock` is untouched.
* Under v3 the CI command's outer `vps-op lcp build` holds host-shared, `lcp` and build. The guard's
  `verify lcp build` then succeeds from the ancestor's fdinfo, and the body runs once (W1: one journal operation,
  no second one). A manual run on the host (`bash docker/scripts/deploy-vps.sh <sha> develop`) is re-executed by
  the guard under `vps-op lcp build` (G1).

### V.4 Item 2: the CI command (`.github/workflows/deploy-dev-vps.yml`)

```
VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- bash -c "set -euo pipefail;
  /usr/local/sbin/vps-op verify lcp build || { echo '…not provable — nothing changed' >&2; exit 64; };
  cd '$VPS_DEPLOY_PATH'; timeout 5m git fetch --quiet origin develop;
  git -c advice.detachedHead=false checkout --quiet --detach '$GITHUB_SHA';
  DEPLOY_PATH='$VPS_DEPLOY_PATH' exec bash docker/scripts/deploy-vps.sh '$GITHUB_SHA' develop"   (one line; ssh stdin /dev/null)
```

* **Outer `build`, not example 2's `light` (F-18, confirmed).** Under the outer `build`, every 75 (another LCP
  operation, the build lock, admission, the protected period) happens **before** the checkout, so
  HEAD = `current-deploy.sha` (W2 to W5). The same refusals under example 2 leave HEAD at the new commit with the
  old marker (X2 to X4). The consequences are those F-18 lists:
  - the 04:30 backup-health probe reports `deployment-drift`;
  - the 03:15 cron runs the new commit's backup script against the old stack;
  - §10's "nothing was changed" is false.
  The cost of `build`: fetch and checkout (seconds) are inside the build lock.
* **`VPS_OP_BUILD_WAIT=900` reaches vps-op**: it is an assignment prefix of the remote command, so the outer vps-op
  process itself receives it. It does not depend on vps-op passing the environment on to an inner upgrade (the
  F-18(e) concern applies only to example 2). It is the only `VPS_OP_*` name outside the hashed block (W1, S5).
* **`verify` before the checkout** is the CI-side recursion breaker (V.8). It is outside the hashed block and
  costs nothing on v3.
* **Plain git checkout flow kept** (fetch, detached checkout, script from the checkout). No `bash -s`, no
  streaming. The fetch is bounded (`timeout 5m`: it runs under the host-wide build lock and git has no network
  timeout). The deploy is `exec`'d, so it is the coordinator's direct child and a stop request reaches it (V.6).
* **Exit codes:**

  | rc | Meaning | CI message |
  | --- | --- | --- |
  | 75 | another LCP operation, the build lock, admission or the protected period | "busy … NOTHING was changed — retry later"; names the LCP no-deploy window **04:00 to 05:15 UTC** (F-29) |
  | 64 | refused | "do not retry blindly" |
  | 70 | lock file missing | "infrastructure problem" |
  | 124 | the CI-side fetch did not finish in 5 min (before the checkout) | "nothing was changed — retry later" |
  | 255 | ssh failed or the session was lost | "outcome UNKNOWN": the deploy may not have started, may still run or may have finished; check `current-deploy.sha`, HEAD and `deploy.log` read-only before re-running |
  | other | the deploy failed or was stopped | points to deploy-vps.sh's final-state line (HEAD vs `current-deploy.sha`) and the host log; it no longer claims a rollback |

* **SSH:** `StrictHostKeyChecking=yes`, `IdentitiesOnly`, `BatchMode`, **`ServerAliveInterval=30`,
  `ServerAliveCountMax=6`** (F-12; the probe and the stage workflows already use keepalives).
  `VPS_DEPLOY_PATH` is shape-validated before use.
* **`timeout-minutes: 55`** (F-28; was 30). Worst case before the body: host wait 600 s + build wait 900 s
  (+ 900 s if admission has its own budget, which is unknown without the source) + deploy ≈ 4.5 min + failure path
  ≈ 7 min (health 150 s, rollback rebuild, health 150 s) ≈ **51.5 min**. 55 gives margin; S7 fails below 50.
  A pathological hang can exceed the job timeout, because the per-step bounds of V.6 add up to more than the
  margin. That is safe now: the dropped session no longer kills the body (P1, P2), the body finishes its own
  failure path, and the outcome is in the host log. **Cancelling the run does not stop a remote deploy** (F-13).

### V.5 Static checks (contract §14 "Static (CI)"; nothing executed)

`docker/scripts/test/vps-op-static.check.sh` runs in the verify job. It reads, parses and hashes; it never runs a
checked script.

| Check | What it verifies |
| --- | --- |
| S1 | `bash -n` of every product script |
| S2 | shebang on line 1; guard marker on line 2; first command on line 3 |
| S3 | exactly one block; identity hash; **line 3 byte-exact (`od` compare: no CR, no trailing space) and the only `^VPS_OP_PROJECT=` line** (F-21); `set -euo pipefail` after the block |
| S4 | no `VPS_OP_BYPASS` outside the block |
| S5 | no `VPS_OP_*` other than `VPS_OP_BUILD_WAIT=900` in workflows, product scripts and kits |
| S6 | every vps-op call is for project `lcp` |
| S7 | outer build; verify before the checkout; no `bash -s`; timeout ≥ 50; both ServerAlive options; 75/64/70 mapped |
| S8 | the backup takes no vps-op lock |

`--kit <dir>` checks sealed kits without editing them: kit 3.2 passes today (11 kit files).
`vps-op-static.check.test.sh` mutates copies, and every mutation must fail the checker:
- M2c: line 3 turned into a heredoc. This neutralises the guard, while hash, `bash -n` and first-command all
  still pass.
- M2/M2b/M2d/M2e: kind light or read, a CR, a trailing space.
- M2f: a second project line.
- M11b: a timeout of 45 minutes.
- M11c: no ServerAliveCountMax.
- and others.
The review's F-21 bypass is closed.

### V.6 Deploy body outside the hashed block: log, bounds, stops and failures

* **Host log that never fails a write.**
  - `trap '' PIPE` for the whole run; the output goes through `tee -p -a "$STATE_DIR/deploy.log" /dev/null`.
  - `/dev/null` is a second output that cannot fail, so tee never stops reading: a write by the script cannot
    fail even when the SSH channel **and** the log are gone (no state directory, a symlinked log path, a full
    disk). tee ignores INT/TERM/HUP, so a stop aimed at the whole process group cannot cut the log short.
  - The log is mode 600, created under `umask 077`, never written through a symlink (then the run continues
    with a warning and no file), and rotated above 5 MiB (one previous file kept).
  - Content: the script's own output, the same text as the CI log, including on failure `compose ps` and the
    last 25 api/web log lines (application log lines; up to about 10 MiB in two files). Never the env file.
  - The first output line is the deploy banner `[deploy] <UTC> start <sha> (<branch>)`.
* **Bounded steps**, `timeout --kill-after=60s`:

  | Step | Bound | Override |
  | --- | --- | --- |
  | git fetch | 5 min | `DEPLOY_TIMEOUT_FETCH` |
  | compose config / ps / logs | 1 min | `DEPLOY_TIMEOUT_META` |
  | api build | 15 min | `DEPLOY_TIMEOUT_BUILD_API` |
  | web build | 10 min | `DEPLOY_TIMEOUT_BUILD_WEB` |
  | one-off checks (GCS, ownership) | 3 min | `DEPLOY_TIMEOUT_RUN` |
  | each `up` | 5 min | `DEPLOY_TIMEOUT_UP` |

  The build and `up` bounds are about 3× the longest expected step. All are environment overrides for the
  owner, not for CI (CI sets none).
* **Stop requests reach the running step.** GNU `timeout` runs each step in its **own process group**, so a stop
  aimed at the script, or at its process group, would not reach it. Each step therefore runs as a background job
  whose pid the script keeps. On INT/TERM/HUP the script forwards the stop to the step's group and to any other
  child it has (a stop can land before a step's pid is recorded), never to the log writer. It waits for the step
  (timeout escalates to KILL after 60 s) by polling `/proc`, never with bash's `wait` builtin, which was seen to
  block for ever after the step had ended (most often when the step and the script are signalled at once), and
  then exits 130/143/129. That wait is bounded by the kill bound plus 5 s.
* **Exit is bounded.** While a redirected step runs (`… > file`, `… >&2`), bash keeps a saved copy of the log pipe,
  and a stop exits inside that redirection. The exit handler therefore closes every descriptor that still leads
  into the log pipe, so the log writer ends at once with the log complete, and waits for it at most 5 s more. A
  stopped run ends within the step's kill bound plus about 5 s (10 s at most). The coordinator's locks are held
  until then, and never longer.
* **What a stop leaves behind:**
  - before the stack stage (preconditions, fetch, checkout, builds, the one-off checks): HEAD is restored to
    `current-deploy.sha`. Nothing running was touched. After a build, the `:latest` image tags may already
    point at the new commit's images; the next deployment rebuilds both;
  - during the stack stage (`up postgres`, `up api web`, health): HEAD is left at the new commit **on purpose**,
    because containers may already run parts of it. The script says so; finish with a normal deploy;
  - during the automatic rollback (from the rollback's own checkout on): the script says the stack may be partly
    rolled back.
* **Failures:**
  - before the script's own checkout is complete (preconditions, fetch, ancestry, dirty tree): an error, HEAD
    restored to `current-deploy.sha` (the CI command has already checked the target out), exit 1. A dirty tree or
    `NO_AUTO_ROLLBACK=1` is never forced;
  - after the checkout, before any build (the service guard): HEAD restored, exit 1;
  - after a build has started, a failure or timeout of any step, or failed health checks: the automatic rollback
    (rebuild the previous images, `up`, health) under the same bounds, so HEAD = `current-deploy.sha` and the
    `:latest` tags match the running containers again (F-14). This includes a failed **build**, which now
    rebuilds the previous images and recreates api/web when the rebuilt images get new IDs (cold cache);
  - `NO_AUTO_ROLLBACK=1` keeps the old behaviour (nothing undone).
* **Final-state line.** Every unsuccessful run ends with one final-state line, `set -e` exits included. It
  compares the two values the backup-health probe and the Stage 2A verifier compare:
  - `[deploy] final state: HEAD=<sha> current-deploy.sha=<sha> (settled)`;
  - `(HEAD settled — STACK STATE UNKNOWN: <why>; check read-only: …)` after a failed rollback, or after a stop
    during the stack stage or the rollback;
  - `(DIFFERENT — …)`.

  The read-only checks it names are compose ps, `readyz` and the host log.
* Recommended later: a `verify` before `up` and before the rollback, SHA-tagged images (a light, fast rollback
  and no mixed tags after a stop), a mutation-phase marker, a wall-clock deadline in the health wait (it counts
  sleeps today: up to about 4× `HEALTH_TIMEOUT_S` with slow curls).

### V.7 Item 3: nightly backup and deploy

* `backup-postgres.sh` is **not wrapped** and takes no vps-op lock (S8, B4). Its only change on this branch is
  the optional compose wrapper (§2, inert). The two crontab lines stay **byte-identical**. The probe's
  "script blob = HEAD" check holds after the deploy, as for any deploy.
* **Interaction** (B1 to B3, double):
  - A deploy that starts during the backup **waits** in admission ("LCP backup lock held"), then deploys.
  - A backup that starts during a deploy is **never skipped**: it does not compete for `lcp` or build.
  - Admission then keeps later builds out while the backup runs.
  - Without wrapping there is no cycle: the backup waits for nothing that a deploy holds.
* **F-15 (bounded deadlock): no LCP backup path waits for the build lock.**
  - the cron backup: unwrapped;
  - the B30 recovery-set run: specified as `light` (V.10);
  - the kit's backups: never `build` (V.10);
  - the A3 restore rehearsal: `light` (it builds nothing). If the owner wants admission for its memory use, it
    may run as `build`, but then it must not hold the LCP backup lock before vps-op admits it.
  Other projects' backups are host check **H-11**.
* **F-19(b) (racy detection), with evidence.** The double detects "LCP backup lock held" by a momentary shared
  test-acquire (`flock -n -s`), which is the plausible implementation. Such a test-acquire, at the instant the
  03:15 backup runs its own `flock -n 9` (`backup-postgres.sh`:85), makes the backup exit 75 "already running":
  a missed backup, reported by the 03:45 check and the 04:30 alert. The window is microseconds per 15 s
  admission poll, and only while a build waits in admission at 03:15. The detection method is a **source
  question** (isolation terminal). If it is a test-acquire, either v3.1 reads `/proc/locks` (review
  recommendation 7), or LCP changes `flock -n 9` to `flock -w 5 9`. That absorbs a momentary probe, and a real
  running backup still exits 75 after 5 s. The change is prepared as an option only; it is not made.
* **`docker builder prune` (prepared, not installed):** the weekly root cron line becomes
  `/usr/local/sbin/vps-op lcp build -- /usr/bin/docker builder prune -f`, with the schedule unchanged and no
  `VPS_OP_*` variable.
  - It then never prunes during anyone's build.
  - A 75 (admission or protected period) skips one week, which is harmless.
  - Host check: the current line and its time. If it falls in 04:00 to 05:15 UTC it would always get 75, so move
    it.
  - It prunes the dockerd-wide cache of every project. Classifying it as `lcp` is the contract's choice
    (example 6, "LCP approval").

### V.8 Item 8: rollback of the coordinator to v2, recursion, breaker

* **F-20 confirmed.** Under v2/v1 there is no `verify`. The guard's line 4 fails silently and line 6 execs the
  coordinator, whose child runs the guard again. The outcome depends on v2's unknown nesting rule. With the double's
  two models:
  - a v2 that trusts its own nesting hint gives **unbounded re-entry** holding host-shared, `lcp` and build (R1;
    the double stops it at depth 12);
  - a v2 that re-locks when nested gives a **permanent 75**, and the body never runs (R2).
  The contract's "Guard v2 still works on v2 … takes the locks normally" (§2, §15) is **not supported** by the
  guard text. This contradiction is reported to the isolation terminal.
* **Breaker without touching the hashed block (implemented):** the CI command runs `vps-op verify lcp build`
  first, before the checkout. On a coordinator without `verify` it exits 64, with no checkout and no recursion
  (R3, both models). On v3 it passes (W1). It covers the CI path only. A manual `bash deploy-vps.sh` on the host
  under v2 still recurses, hence the runbook rule below.
* **Guard v2.1 candidate (test copy only, never in the product script):**
  - a fail-closed re-entry marker `VPS_OP_GUARD_REENTRY`;
  - on v2-hint it gives 64 after one level, with no loop (R4);
  - on v3 the body runs once (R5);
  - a forged marker on v3 gives 64, never a bypass (R6).
  The review's alternative (a breaker on line 3, inside the identity loophole) is **rejected**: it relies on the
  F-21 loophole that S3 now closes, and it diverges from the coordinator-owned block. Guard v2.1 must come from
  the isolation terminal (V.10).
* **Rollback runbook (amends contract §15):**
  1. **Before** reinstalling `vps-op.v2`, freeze LCP deploys or revert the guard, in one of two ways:
     - *revert*: revert the guard and the CI wrapping in a normal LCP release while v3 is still installed. The
       revert deploy itself runs coordinated. Without the guard `deploy-vps.sh` works as before;
     - *freeze*: disable the `deploy-dev-vps` workflow, and agree that nobody runs `deploy-vps.sh` by hand.
  2. Only then reinstall v2. Apply the same rule to every other project that carries guard v2 (CS ×4, Marcom ×1,
     contract §16). That is outside LCP's scope; it is flagged to the isolation terminal.
  3. Do not rely on "guard v2 on v2" until **H-RB1** passes (body exactly once, rc 0, one acquisition, no nested
     75, bounded process count; a second op → 75). **H-RB2**: the v2.1 candidate under v2 gives 64 at re-entry.
     **H-RB3**: rehearse freeze → v2 → an unguarded LCP deploy → back to v3.
  4. A v3 to v3.x upgrade needs nothing from LCP, as long as `verify`, the grammar and the codes are kept.

### V.9 Item 7: tests, and the host acceptance checklist

**Offline suites** (local, root; no Docker daemon needed; every coordinator behaviour comes from the test double):

| Suite | What it covers | Total when written |
| --- | --- | --- |
| `docker/scripts/test/vps-op-static.check.sh` (runs in CI) | guard bytes and identity, line 3, no bypass / tuning variables, the remote command byte-identical to a pinned template (from the run text without comments), the job timeout without a YAML library, on_stop without bash's `wait` (S9) | 20 |
| `docker/scripts/test/vps-op-static.check.test.sh` | 36 mutations, each must fail the checker | 36 |
| `docker/scripts/test/vps-op-v3.test.sh` | G (guard and contract probes), F (bounded steps), P (lost session, host log), W (the workflow's own run block), S (stops under **both** stop models of the double, including stops during redirected steps; the pid race; fetch bound; early failures; `set -e` exits; a failed rollback; S14 a stop stress under a third, children-first model), X (contract example 2, for comparison), R (v2 models, breaker, v2.1 candidate), B (backup vs deploy), L (through the wrapper) | 106 |
| `ops/host/test/lcp-compose.test.sh` | the wrapper's allow-list, pinning, env snapshot, raw env_file check and policy, including the reviews' probes | 73 |

Proven only against the double's models (not against the real coordinator): the lock, admission, protected-period
and nesting outcomes (G2–G14, W2–W7, B1–B3, R1–R6) and the stop cases (G10, S1–S4, S8, S9: the step is stopped
and the coordinator ends promptly, under both the group and the direct-child stop model; S14: repeated stops under
the children-first model). Independent of the coordinator model, given that the guard passes: F, P, G15–G17,
W1/W8, S5/S6, S10–S13, L and the static checks.

**Host acceptance checklist** (an authorized window, as `leadpro`, harmless probe bodies only; never the real
deploy body; **never `integrate_guard.sh test` with v3**). Record every output, failed ones included.

1. **Before the merge to `develop`:**
   - **E1** exactly as the contract gives it and **argument-less**:
     `VPS_OP_LOCKDIR=/run/vps-op-test-nolocks bash docker/scripts/deploy-vps.sh` gives rc 70 before the body.
     With arguments, a future v3.1 that ignores LOCKDIR for leadpro would take the real locks (F-31).
   - The contract §14 probes: lock order `lcp:build`; a second LCP op gives 75; a forged `VPS_OP_ACTIVE` gives no
     bypass; bypass gives 64; stdin without a wrapper gives 64; serialization against a root CS/web probe;
     `VPS_OP_BUILD_MIN_MEM_MB=999999` gives 75; `VPS_OP_BLACKOUT=00:00-23:59` gives 75; TERM leaves no orphan;
     the journal holds no command content (H-01).
   - Review **H-02 to H-13**, with LCP's additions:

     | Test | What it checks |
     | --- | --- |
     | H-02 | (canonical `/run/lock` paths only) the CI shape exactly: cwd, relative `$0`, args, `DEPLOY_PATH`, `VPS_OP_BUILD_WAIT` preserved; stdin passthrough; exactly one journal op `kind=build`; **`vps-op verify lcp build` prints nothing on stdout** (the guard silences only stderr) |
     | H-03 | outer build, build lock held, in a scratch repo: 75 with HEAD unchanged |
     | H-04 | SIGKILL of vps-op |
     | H-04b | as leadpro: `vps-op lcp build -- bash -c 'timeout 120 sleep 100; :'`, then TERM vps-op — does `sleep` survive? (which stop model the real v3 follows) |
     | H-04c | the same with a guarded harmless probe whose bounded step is `sleep`: no surviving step; the locks are free only after the step ended |
     | H-04d | stop a guarded harmless script while it runs a REDIRECTED bounded step (`… > file` and `… >&2`): the coordinator must end within the step's kill bound + 5 s, with the locks free and no surviving step |
     | H-05 | ssh client killed, with and without `-tt` |
     | H-06 | backup detection as leadpro (hidepid?) |
     | H-07 | LOCKDIR |
     | H-08 | `flock(1)` ancestors |
     | H-09 | lock file modes |
     | H-10 | no `VPS_OP_*` / `BASH_ENV` in leadpro's startup files; `sshd -T` |
     | H-11 | the backup inventory |
     | H-12 | BuildKit `oom_score_adj` and cgroup |
     | H-13 | waited seconds + run time well under 55 min |

   - **Memory:** `MemAvailable` at the usual deploy times (admission needs ≥ 3,840 MB, or every deploy waits and
     then gets 75). With the follow-up limits deploy (§5), in addition:
     - after the first limited deploy, `docker stats --no-stream`;
     - `docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}'` for the three containers;
     - inside the api container,
       `node -e 'console.log(require("v8").getHeapStatistics().heap_size_limit/1048576)'`, which should be about
       512 to 600, not about 8,000.
2. **Release verification** (the first guarded deploy):
   - the journal shows **one** `project=lcp kind=build user=leadpro start` and `end … rc=0`;
   - **deviation from contract §14:** with the outer wrapper the logged command is the `bash -c` (the double
     logs `cmd=bash`), not `bash:deploy-vps.sh`. H-02 records the real v3 form, and the criterion is "one
     operation, kind build, rc 0";
   - schema fingerprint **`fae275efc409c5020a792a7fb0d59689` unchanged** (this release migrates nothing; the role
     split is not applied);
   - `current-deploy.sha` = the merged commit (no longer `cd08c733`);
   - the CI run concludes success;
   - `$STATE_DIR/deploy.log` exists with mode 600;
   - the next 03:15 backup and the 04:30 probe stay green.
3. **Before any v2 rollback:** H-RB1, H-RB2 and H-RB3 (V.8).

### V.10 Item 4: every SSH / host entry point, its kind and its wrapping

(`<evidence>` = the workstream's evidence directory, outside Git: the patch specs for frozen lines are not part of
this repository.)

| Entry point | Kind | Wrapping (this branch, or a patch spec for a frozen line) |
| --- | --- | --- |
| deploy workflow → `deploy-vps.sh` (and its rollback) | build | **implemented**: outer `vps-op lcp build` + guard v2 |
| manual deploy / manual rollback on the host (`bash docker/scripts/deploy-vps.sh <sha>`) | build | the guard re-runs it under `vps-op lcp build` (G1) |
| cron 03:15 `backup-postgres.sh` | — | **unwrapped** (item 3); admission sees its lock |
| cron 03:45 `backup-check.sh` (read-only) | — | unwrapped (no docker; never blocked) |
| backup-health probe (`export-ready`, `30 4 * * *`, `bash -s` read-only verifier) | read-only | **unchanged** (export-ready is not edited). It is inside the protected period, so it must never become `build` or `light`: F-24, its own key and policy in the later key split |
| first database init / seed (`compose --profile migrate run`, HOSTINGER §7) | build (builds the migrate image) | owner runs `vps-op lcp build -- docker compose … run --rm migrate` |
| Stage 2A `ops/b25-stage2a-fs-activation-tooling` @ `719c37b`: 41 `ssh vps "… bash -s"` | 40 light, `schema-apply` build | spec `<evidence>/patches/v3/stage2a-719c37b-vps-op.patch`: 40 × `vps-op lcp light -- bash -s`, `schema-apply` (the only phase with a `docker build`, `b25-stage1-apply.sh`:552) `VPS_OP_BUILD_WAIT=900 … lcp build -- bash -s`. Job timeout 60 min ≥ 10 + 15 + work |
| Stage 2B `ops/b25-stage2b-migration-tooling-cd08c733` @ `5b26437`: 4 phases | preflight light; dry-run, copy-verify, postverify **build** | spec `<evidence>/patches/v3/stage2b-5b26437-vps-op.patch` (**v2**). v1 marked only the dry-run as build, but `stage2b_image_ensure` (`b25-stage2b-apply.sh`:240-250, a `docker build` when the image is missing) is called by dry-run :366, copy-verify :386 **and** postverify :414. v1 is kept as `….SUPERSEDED-v1-dry-run-only.patch`. The test edit is in `b25-stage2b.test.sh` (~:706). Job timeout 90 min. The api recreate in the Stage 2A/2B tooling (`compose up -d --no-deps --force-recreate api`) applies the new container limits; a `docker restart` would not |
| B30 recovery runner (Workstream C) @ `de0f2b8` | light (pg_dump + tar; no build) | spec `<evidence>/patches/v3/b30-runner-de0f2b8-vps-op.patch`: `ssh vps '/usr/local/sbin/vps-op lcp light -- bash -s' <`, test lines 64 and 525, and the ssh stub's accepted command. Its nested `backup-postgres.sh` takes no vps-op lock |
| A3 restore rehearsal (kit `a3_run` → toolkit) | light (or build, see V.7) | via the kit spec below |
| operator kit 3.2 → **kit 3.3 spec** (sealed kit not edited) | builds build, writes light | below |
| `docker builder prune` (weekly root cron) | build | prepared line (V.7) |
| role split SQL, uid migration, credential rotation, in-place restore (owner) | light | the owner runs each as `vps-op lcp light -- <command>`, with the api stopped where the procedure says |

**Patch-spec results** (applied to scratch clones only, never to the frozen branches):

| Spec | Result |
| --- | --- |
| B30 unit suite, patched | **330 passed, 0 failed** (run1 320/10: the ssh stub still accepted only `bash -s`; the stub change is part of the spec) |
| Stage 2B suite, patched v2 | **272 passed, 2 failed**; spec v1 272/2; unpatched on the same clone 272/2. Both failures compare against the pinned Stage 2A ops commit `66807b5b…`, which is absent from the scratch clone (`git cat-file` fails). They are environment artifacts, identical with and without the patch |
| Stage 2A | the extracted verifier |

**Stage 2A condition 9 at `719c37b`.** The reader (`<evidence>/analysis/stage2a-deploy-log.awk`, extracted verbatim) reads
the **api container log** (entrypoint banner first, no untimestamped line), not the SSH output of the deploy.
vps-op and the guard write to the SSH session's stderr and the journal, never into the container log. Offline:
`dlog_first_is_banner=true`, `run_banner_before_init=true` for a guarded deploy's container; the negative control
(one foreign line before the banner) is `false` (`<evidence>/logs/v3/stage2a-cond9-offline.log`). G16 adds that nothing
from vps-op or the guard precedes the deploy's own first line on stdout/stderr either. Real-v3 silence of
`verify` on stdout is H-02.

**Kit 3.3 command-wrap spec** (kit 3.2 = the sealed `final-package-a3/kit-v3.2/operator-kit-v3.2.tar.gz`; line numbers are from its extracted copy, verified identical with `diff -r`; the owner reviews kit 3.3):

* a helper in `lib.sh`:
  ```
  _vps_op() {   # <light|build> <argv…>
    case "$1" in
      light) shift; /usr/local/sbin/vps-op lcp light -- "$@" ;;
      build) shift; VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- "$@" ;;
      *) return 64 ;;
    esac
  }
  ```
  The exit code 75 is mapped to `_halt <step> "VPS busy (75) — this step changed nothing; retry later"`, and
  64/70 to a hard halt.
* **build:**
  - `_reh_compose … build` (`steps-rehearsal.sh`:235, 236, 250, 252) and the baseline `docker build` :245. In
    `_reh_compose` (:21-25) the inner command becomes `_clean_env REHEARSAL_TAG=… VPS_OP_BUILD_WAIT=900
    /usr/local/sbin/vps-op lcp build -- docker compose …` when the subcommand is `build`. `_clean_env` (`lib.sh`:718)
    is `env -u … NAME=value cmd`, so the assignment reaches vps-op;
  - `b_build` (`steps-production.sh`:482, through `_prod_compose`, `lib.sh`:775).
* **light:** the write steps `s_apply` (`steps-production.sh`:180), `b_apply` :545 (`_p_backfill`,
  `lib.sh`:830), `s3_apply` (`steps-waves.sh`:382), the `_ppsql_write*` helpers, and `a3_run`
  (`steps-recovery.sh`:344). Wrap each at the step's first change, so that a 75 means "this step changed
  nothing". Read-only `_prod_psql_ro` stays unwrapped (or `read`).
* **never build:** any backup step.
* Deploys started by the kit (`_host_env … deploy-vps.sh`) need nothing: the guard coordinates them.
  `_host_env` passes no `VPS_OP_*`, so the default build wait applies.
* `ws_deploy_ff` (`workstation.sh`:238) only pushes; the resulting CI deploy is coordinated.
* `vps-op-static.check.sh --kit <kit 3.3 dir>` must pass. Today kit 3.2 has no vps-op use at all.

### V.11 Review findings: what was incorporated, and what was not

| Finding | Outcome |
| --- | --- |
| F-21 | **done**: line 3 byte-exact and unique, plus the hash (S3, M2–M2f) |
| F-18 | **done**: outer build; `VPS_OP_BUILD_WAIT=900` is a prefix on the outer vps-op (W1–W5 vs X2–X4) |
| F-28 / F-12 | **done**: 55 min, ServerAlive 30/6, explicit 75/64/70/255 messages, `trap '' PIPE` + `tee -p` to `$STATE_DIR/deploy.log` (600, rotated, outside the block); condition 9 unaffected (V.10) |
| F-09 | **done**: bounds of V.6 into the one failure path (F1–F5) |
| F-15 | **done** (analysis): no LCP backup path waits for the build lock; H-11 for the other projects |
| F-20 | **done**: runbook amendment, H-RB1–3, CI-side breaker outside the block, no unhashed breaker in the block, guard v2.1 requested |
| F-19 | (a) **done** (backup stays unwrapped); (b) analysed, source question + prepared option (V.7) |
| F-29 | **done** in the 75 message |
| F-14 | partly: the rollback rebuilds so the tags match again; SHA tags remain a recommendation |
| F-01 / F-02 / F-03 / F-04 / F-05 / F-06 / F-07 / F-10 / F-11 / F-16 / F-17 | coordinator side (v3.1) or host tests; nothing LCP can fix in this release |
| F-08 | stated plainly: LCP builds are serialized, admission-checked and kept out of the protected period, **not** capped, paused or OOM-preferred |
| F-05, F-01, F-02, F-22 to F-25 (gate, keys) | **later phase. Not implemented:** no gate, no forced command, `VPS_SSH_KEY` untouched (V.13) |
| F-30, F-31, F-32 | patch specs (V.10); E1 kept argument-less; H-02 |

**Diff review of the integration (D-xx), outcome:**

| Finding | Outcome |
| --- | --- |
| D-01 | **fixed**: stops are forwarded to the step's process group; G10, S1–S4 under both stop models |
| D-02 | **fixed**: fetch bounded in the CI command and in the script; compose config / ps / logs bounded |
| D-03 | **fixed in the template** (fixed project, pinned root-owned model, allow-listed keys, top-level volume and network checks); the template stays inert and must not be installed before the key-split / docker-group phase |
| D-04 | **fixed**: early failures restore HEAD; the CI message points to the final-state line |
| D-05 | **fixed** before the stack stage; during it HEAD is left on purpose and reported (V.6) |
| D-06 / D-07 | **fixed**: two stop models in the double; canonical lock paths |
| D-08 / D-09 | **fixed**: comment-free run text; awk timeout parse |
| D-13 | **fixed**: `/dev/null` second tee output |
| D-14 / D-16 | documented (V.6) |
| D-15 | **fixed**: 255 = outcome unknown, with read-only checks |
| D-17 | open (recommendation: wall-clock health deadline) |
| D-10 / D-11 / D-12 | the container limits, the uid change and the role split are held back from the coordinator release (§3–§5) |
| D-18 | sound; host test H-02 |
| D-19 | corrected in this document and in `HOSTINGER_VPS_DEPLOYMENT.md` |

**Re-review of the fixes (RR-xx), outcome:**

| Finding | Outcome |
| --- | --- |
| RR-01 (blocker) | **fixed**: the exit handler closes the parked log-pipe descriptors and waits at most 5 s; S8/S9 under both stop models |
| RR-02 | **fixed**: on_stop also stops every other child except the log writer (S13) |
| RR-03 | **fixed**: ROLLING_BACK=1 before the rollback checkout (S12) |
| RR-04 | **fixed**: final state on every unsuccessful exit; "STACK STATE UNKNOWN" instead of "settled" when it is (S10, S11) |
| RR-05 | **fixed**: the remote command must equal a pinned template byte for byte (M23–M25) |
| RR-06 / RR-07 | **fixed in the template**: env file read once into a root-owned snapshot, env_file checked on the raw model, policy on every vector (E1–E8) |
| RR-08 | documented (§2): a must-settle before any installation |
| RR-09 / RR-10 | information; the RR-10 sentence is corrected in V.6 |

### V.12 Item 5: container limits

Held back from the coordinator release (diff review D-10): proposed limits, measurements and the heap cap are in
§5, which is a separate, announced follow-up deploy.

### V.13 Item 6: identities (later phase; nothing implemented)

* **Retracted:** the earlier `lcp-gate` design (branch `claude/rel2-vps-integration`). It rotated `VPS_SSH_KEY` to a restricted ops key and put
  forced commands on it, which would break every consumer of the shared key at once and lock the workstation out
  (F-25). The deploy key's own `lcp-gate deploy` forced command is withdrawn too: the host's **`vps-op-gate`** is
  preferred. Its workflow patch `H1-deploy-workflow-restricted-key.patch` is withdrawn.
* **Plan of record = the review's §7 ordered key split.** In order:
  1. preconditions;
  2. a new CI deploy key (ed25519, trusted machine);
  3. a new `authorized_keys` line `restrict,command="VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op-gate lcp auto"`,
     **with the shared key line untouched**;
  4. a **new** secret, e.g. `VPS_SSH_KEY_DEPLOY`, in a `dev-vps` environment limited to `develop`;
     **never** overwrite `VPS_SSH_KEY`;
  5. H-G2 / H-G3;
  6. a reviewed LCP batch switches the deploy workflow;
  7. the workstation gets its own key (`from=` only if its egress IP is stable);
  8. the probe gets its own read-only key and policy (an owner-approved `export-ready` commit), never gated by
     the protected period;
  9. ops keys in an environment with required reviewers, build-type modes wrapped `build`;
  10. after ≥ 2 healthy probes and ≥ 1 gated deploy, remove the shared key line.
  Each step has a rollback (review §7).
* **`restrict` recommended** over the contract's `no-agent-forwarding,no-X11-forwarding` (F-23: `ssh -N -L`
  tunnels never reach the forced command).
* **Differences from my earlier plan, noted:**
  - It named the new secret `VPS_DEPLOY_SSH_KEY`. The review's name is adopted.
  - It served the probe through the rotated shared key, to avoid an `export-ready` commit. That is withdrawn,
    because it required rotating the shared key.
  - It added a root-owned `AuthorizedKeysFile` (`Match User leadpro` → `/etc/ssh/authorized_keys/%u`), so the
    account cannot edit its own restrictions. This is kept as an **addition** to the review's plan, meaningful
    once the docker group is gone. The review instead lists root-owned startup files, which are complementary.
* **Gate re-validation before installation** (the review's §3.6 list, plus LCP's points):
  - classification of LCP's template = **build**, not the contract's `light`;
  - **this branch's command shape differs from example 2**: outer `build`, a `verify` step, `$GITHUB_SHA`
    quoting. The gate's template (or the CI command at the switch) must be re-matched exactly. Whether the gate
    wraps the received command itself (so CI would drop its own outer wrapper) needs the **gate source** and its
    sha256 `8162b4aa…c6c5` for review;
  - `docker compose ps` gives `read`;
  - the probe is `read` and never protected-period gated (F-24);
  - `bash -s` is refused for the CI key;
  - `env -i` allow-list; `VPS_OP_BUILD_WAIT` comes from the forced command only;
  - DRYRUN and LOCKDIR cannot be chosen by the client;
  - 64/70/75 pass through unchanged.

### V.14 Requests

**Host / owner (an authorized window; read-only unless stated):**

1. The host acceptance checklist of V.9 (E1 argument-less, the §14 probes, H-02 to H-13 with H-04b/H-04c/H-04d), with
   outputs recorded, failed ones included.
2. H-11: what admission counts as a backup, and how each takes its lock.
3. The weekly `docker builder prune` root crontab line and its time (V.7).
4. The first coordinated deploy is the release verification of V.9.

**Coordinator team (isolation terminal):**

1. Guard v2.1, coordinator-owned: a fail-closed re-entry breaker; kinds light/build only; `POSIXLY_CORRECT=1`
   first; re-exec via `/bin/bash -p`; an identity of record over the whole block including the per-project line.
2. Answers from the v3 source: does `verify` print on stdout; the journal `cmd` for `bash -c`; is the environment
   passed through; does `verify` honour `VPS_OP_LOCKDIR`; the backup-lock detection method; is the admission wait
   the same budget as `VPS_OP_BUILD_WAIT`; how a stop reaches the command (child, process group, cgroup);
   SIGPIPE / pdeathsig handling; is vps-op a shell script.
3. v2 / v1 nesting semantics (or H-RB1) before any v2 rollback; corrections to contract §2/§15 and §10.
4. The gate source (sha256 `8162b4aa…`), re-validated on v3 with LCP's template classified `build`.
5. Contract §14: the release-verification `cmd` name under the outer wrapper.
6. The v3.1 recommendations of the independent review.

---

## 2. Least-privilege deploy account (compose wrapper: inert template, do not install yet)

**`ops/host/lcp-compose` must not be installed before the owner approves the key-split / docker-group phase.** It
is a defence-in-depth filter over a rendered compose model, not a proven boundary. Until it is installed,
`deploy-vps.sh` and `backup-postgres.sh` call `docker compose` directly; they switch to `sudo -n lcp-compose` only
when it exists **and** the account is no longer in the docker group.

What needs Docker today (as `leadpro` via the docker group):

| Tool | Docker use | Without the group |
| --- | --- | --- |
| `deploy-vps.sh` | compose config/build/run/up/ps/logs | wrapper (the exact vectors) |
| `backup-postgres.sh` (cron) | compose ps, exec pg_dump | wrapper (2 vectors) |
| `backup-check.sh`, `verify-hosted-backup.sh` | none | unaffected |
| Stage 2A/2B scripts | compose exec (psql, api node), docker inspect/volume/run, recreate api | owner ops window with temporary docker access |
| B30 toolkit, A3 rehearsal | docker run (`--user 0:0` on volumes), network/volume create/rm | ops window |
| Operator kit | compose exec/run/build (project `lcp-rehearsal` too), docker run/ps/image inspect | ops window |

**The wrapper** (root 0755, one sudoers rule `leadpro ALL=(root) NOPASSWD: /usr/local/sbin/lcp-compose`,
`env_reset`):

* **Fixed project:** `-p card-scanner-pro` on every call, and the rendered name must match. The env file may set
  no `COMPOSE_*` name except `COMPOSE_PROFILES`, and no `DOCKER_*` name.
* **Root-owned, pinned model:** the compose model is read from `/etc/lcp-compose/{docker-compose.yml,
  compose.vps.yml}` (directory and files owned by root, not group/world-writable, no symlinks). The checkout's two
  compose files must be byte-identical to them. A deployment that changes a compose file is refused until the
  owner has reviewed the change and re-pinned it. The deploy account owns the checkout, so without this it could
  edit the policy's input.
* **Only the exact argument vectors** of the deployment and the nightly backup. Anything else (`down -v`,
  `exec … sh`, an arbitrary `run`, `--user 0`, psql, redis, `--no-cache`, an extra `-f`, profiles, `logs -f`) is
  refused before docker is called.
* **The env file, read once** (re-review RR-06):
  - the wrapper opens `$STATE_DIR/.env` once and checks the descriptor's real path, owner, mode and type;
  - it copies the content into a root-owned private snapshot (mode 600, removed after the call);
  - compose gets only the snapshot: `--env-file` for interpolation, and a root-generated override that points the
    api's `env_file` at it.

  Root compose never reads the account's `docker/.env` symlink, so swapping it, or rewriting the env file after
  the checks, changes nothing.
* **env_file on the raw pinned model** (re-review RR-07): rendering folds `env_file` into `environment` and drops
  the key, so it is checked before path resolution, interpolation and normalisation. Only the api's `.env` and the
  one-shot migrate service's own file are allowed.
* **Policy on the rendered model** before **every** allowed call, read-only ones (`ps`, `logs`, the backup's
  `pg_dump` exec) included:
  - top-level keys only name / services / volumes / networks;
  - volumes only pgdata / objectdata / redisdata, local to this project: no driver, `driver_opts`, external or
    foreign name;
  - networks only this project's default;
  - services ⊆ {api, web, postgres} with their images;
  - an **allow-list of service keys** (build, command, cpus, depends_on, entrypoint, env_file, environment,
    group_add, healthcheck, image, mem_limit, mem_reservation, networks, ports, profiles, restart, volumes). Hence
    `user`, `privileged`, `cap_add`, `devices`, `device_cgroup_rules`, `security_opt`, `sysctls`,
    `oom_score_adj`, `runtime`, `tmpfs`, `ulimits`, `extra_hosts`, `pid`/`ipc`/`network_mode`/`userns_mode`,
    `cgroup_parent`, `volumes_from`, secrets and configs are refused;
  - `group_add` numeric and never 0;
  - bind mounts only the GCS key (read-only) and `/opt/lead-capture-pro/data/objects`;
  - host ports only on 127.0.0.1;
  - build only `context` = the checkout, the two Dockerfiles, `target`, `args`;
  - `docker/.env` must still be the documented symlink to the mode-600 env file of `leadpro`, which the direct
    (non-wrapper) path uses.
* **Compose runs as a child of the wrapper**, so the snapshot is always removed, and a stop is passed on to it.
* **Residual risk (stated, not solved; settle before any installation):**
  - the build context and the Dockerfiles stay in the account's checkout. Build steps run account-chosen code
    inside BuildKit's sandbox (no host mounts, no privilege, no build-network options). Whether the root client
    ever follows a symlinked Dockerfile or context entry is not proven offline (it needs a daemon test);
  - the image's `USER` is account-chosen: `user:` is refused, but `USER root` in the Dockerfile is not. **Never pin
    the writable objects bind mount** (`/opt/lead-capture-pro/data/objects`) unless the host guarantees that a
    setuid file created there cannot be executed by the account (re-review RR-08). That means the parent
    `/opt/lead-capture-pro/data` is root-owned 0700, or the filesystem is mounted `nosuid`. Alternatively, require
    and verify a non-root numeric image user before `up`;
  - a policy over a rendered model refuses only what it knows about.
* **Tests:** `ops/host/test/lcp-compose.test.sh` renders the policy input with the real client-side
  `docker compose config` from this repository's compose files. It covers:
  - the allow-list;
  - 30 policy mutations, including the diff review's probes (a top-level bind of host `/` with `user: "0:0"`, a
    foreign `COMPOSE_PROJECT_NAME`, `device_cgroup_rules`, `oom_score_adj`, `sysctls`);
  - six pinning cases;
  - eight env-file cases (E1–E8). A swap right after the checks reaches nothing: a real compose given the
    forwarded arguments prints no fragment of the swapped file. The snapshot is removed, a symlinked env file
    is refused, host-file env_files are refused on the raw model, and read-only vectors are policy-checked;
  - the fixed-file checks.

  The acceptance suite's L1–L3 run a coordinated deploy, its rollback and a backup through it.

**Migration (only after the key-split / docker-group phase is approved):**
1. Install the wrapper and the pinned copies (`install -o root -m 644` into `/etc/lcp-compose`), plus the sudoers
   rule (`visudo -c`).
2. `sudo -n -l -U leadpro` shows exactly the one rule.
3. `gpasswd -d leadpro docker`.
4. The next deploy and a manual `bash docker/scripts/backup-postgres.sh` go through the wrapper, and the 04:30
   probe stays green.

* **Every compose-file change** in a release needs the owner to re-pin before its deploy.
* **Ops windows:** the owner adds the account to the docker group for the window (`gpasswd -a`, new SSH sessions
  only) and removes it afterwards.
* **Rollback:** `gpasswd -a leadpro docker`; the scripts fall back automatically.

## 3. to 5. UID change, database role split, resource allocation (follow-up branch)

These three plans belong to commits that are held back from the coordinator release: the explicit
`APP_UID/APP_GID` and the ownership migration tool, the database role split, and the container limits with
the api heap cap. They live on `claude/rel2-vps-op-v3-later`, stacked on this branch, which restores these
sections. Nothing on this branch depends on them.

## 6. Host information still needed (owner / infrastructure terminal, read-only)

1. **Docker group removal** (§2): `id leadpro`, sudo present, `/etc/sudoers.d` included.
2. **UID** (§3): `getent passwd 999; getent group 999` (confirm the CS storage account); for the candidate
   `getent passwd 59999; getent group 59999`; `/etc/subuid` + `/etc/subgid` ranges;
   `ps -eo uid,user,comm | awk '$1==999 || $1==59999 || $1==70'`; every other project's container users:
   `docker ps -q | xargs -r docker inspect -f '{{.Name}} {{.Config.User}}'`; `getent passwd 70` (postgres container).
3. **Role split** (§4): inside the postgres container `select rolname, rolsuper from pg_roles where rolname !~ '^pg_'`,
   `show password_encryption`, `show log_statement` (must not log the password statements); confirm the api's
   `DATABASE_URL` user = `POSTGRES_USER`.
4. **Kit 3.3 / ops re-pins** (owner-reviewed): the vps-op command wraps of V.10, the wave rule for owner-role
   migrations, restore role creation via `dump-roles.sh`, the 999 constants after the uid flip.
5. Coordinator-related host checks and requests: §1, V.9 and V.14.

## 7. Contradictions found (code is authoritative; reported, not silently fixed)

* Contract §2 / §15 say guard v2 "still works on v2"; the guard text has no re-entry breaker (V.8, F-20).
* Contract §10 "75 = nothing was changed" does not hold for its own example 2 (outer `light`): a 75 after the
  checkout leaves HEAD ≠ `current-deploy.sha` (V.4, F-18). This branch uses the outer `build`.
* Contract §2 / §14 identity check excludes the project/kind line, so it does not prove the guard is active
  (F-21); the static check pins that line (V.5).
* Contract §14 release verification expects `cmd=bash:deploy-vps.sh`; with the whole command wrapped, vps-op runs
  a `bash -c` (V.9). Contract §14 classifies LCP's CI template as `light` for the gate; it must be `build` (V.13).
* `artifacts/api-server/src/lib/db-identity.ts`:6 and `db-target.ts`:235 say `pg_control_system()` is
  superuser-only by default; on PostgreSQL 16 its ACL is NULL = EXECUTE for PUBLIC.
* `docs/BACKUP_AND_RECOVERY.md` §4.1 / the toolkit's "create the dump's owner role" holds only while one role owns
  everything — it breaks after a role split (documented, helper added).
* The api receives `POSTGRES_PASSWORD` (superuser) through `env_file: .env`; a role split alone does not remove
  superuser reach (the role-split plan, §4 on the follow-up branch, covers it).
