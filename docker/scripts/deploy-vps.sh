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
#
# A stop request (INT/TERM/HUP from the coordinator, which "stops the whole
# build first") is forwarded to the running bounded step — each step runs in
# its own process group under `timeout`, so a signal aimed at this script or
# its process group would not reach it — and the script then exits 143/130/129.
# Before the stack is touched it restores HEAD to current-deploy.sha; during the
# stack stage it leaves HEAD and says so. Every exit prints a final-state line
# (HEAD vs current-deploy.sha).
# =============================================================================
set -euo pipefail

SHA="${1:?usage: deploy-vps.sh <git-sha> [branch]}"
BRANCH="${2:-develop}"
APP_DIR="${DEPLOY_PATH:-/opt/lead-capture-pro/app}"
STATE_DIR="${STATE_DIR:-/opt/lead-capture-pro/env}"
ENV_FILE="$STATE_DIR/.env"
HEALTH_URL="http://127.0.0.1:18080"
HEALTH_TIMEOUT_S="${HEALTH_TIMEOUT_S:-150}"
# The previous known-good commit, read before anything else: every failure or
# stop before the stack is touched restores HEAD to it (the CI command checks
# the target out BEFORE this script runs).
PREV_GOOD=""
[ -f "$STATE_DIR/current-deploy.sha" ] && PREV_GOOD="$(cat "$STATE_DIR/current-deploy.sha")"
STAGE=pre
FINAL_PRINTED=0
STACK_UNKNOWN=""   # set when the running stack may not match either commit (a failed rollback, a stop during the stack stage or the rollback)

# ── Survive a lost SSH session (review F-12) ────────────────────────────────
# CI runs this over a non-PTY SSH session. When that session drops (job
# timeout, cancelled run, idle network), nothing signals this script, but its
# next write to the dead channel would kill it with SIGPIPE — possibly in the
# middle of `compose up`, or before the automatic rollback. So SIGPIPE is
# ignored for the whole run, and the output also goes to a private host log
# written by `tee -p`, which keeps writing the file when its stdout is gone.
# The body then always completes its own success or rollback path. The log
# holds this script's output only (the same text the CI log shows: SHAs,
# build output, compose status, on failure the last 25 api/web log lines) —
# never the env file. Mode 600 under the state directory; rotated at 5 MiB
# (one previous file kept). tee always has /dev/null as a second output that
# cannot fail, so it never stops reading: a write by this script cannot fail
# even when the channel AND the log are gone (no state directory, a symlinked
# log path, a full disk). tee ignores INT/TERM/HUP, so a stop aimed at the
# whole process group cannot cut the log short.
DEPLOY_LOG="$STATE_DIR/deploy.log"
trap '' PIPE
LOG_TARGET=/dev/null
if [ -d "$STATE_DIR" ] && [ ! -L "$DEPLOY_LOG" ]; then
  if [ -f "$DEPLOY_LOG" ] && [ "$(stat -c %s "$DEPLOY_LOG")" -gt 5242880 ]; then mv -f "$DEPLOY_LOG" "$DEPLOY_LOG.1"; fi
  if ( umask 077; : >> "$DEPLOY_LOG" ) 2>/dev/null && chmod 600 "$DEPLOY_LOG" 2>/dev/null; then LOG_TARGET="$DEPLOY_LOG"; fi
fi
exec > >(trap '' INT TERM HUP; exec tee -p -a "$LOG_TARGET" /dev/null) 2>&1
TEE_PID=$!
TEE_PIPE="$(readlink "/proc/$$/fd/1" 2>/dev/null || true)"
# The run's last act (review RR-01, RR-04). On an unsuccessful exit that has not
# printed it yet (a `set -e` exit), the final-state line. Then every descriptor
# of this shell that still leads into the log pipe is closed: while a REDIRECTED
# step runs (`… > file`, `… >&2`) bash parks a copy of the pipe on a saved
# descriptor (≥ 10), and a stop can exit inside that redirection, so closing
# 1 and 2 alone would leave tee without EOF. tee then gets at most 5 s to drain:
# never an unbounded wait, because the coordinator's locks are held until this
# process has ended.
on_exit() {
  local rc=$? fd
  [ "$rc" = 0 ] || [ "$FINAL_PRINTED" = 1 ] || final_state
  exec 1>&- 2>&-
  if [ -n "$TEE_PIPE" ]; then
    for fd in /proc/$$/fd/*; do
      fd="${fd##*/}"; [ "$fd" -gt 2 ] 2>/dev/null || continue
      [ "$(readlink "/proc/$$/fd/$fd" 2>/dev/null)" = "$TEE_PIPE" ] && eval "exec $fd>&-"
    done
  fi
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 "$TEE_PID" 2>/dev/null || break; sleep 0.25; done
}
trap on_exit EXIT
echo "[deploy] $(date -u +%FT%TZ) start $SHA ($BRANCH)"
[ "$LOG_TARGET" != /dev/null ] || echo "[deploy] WARNING: no host log ($DEPLOY_LOG: state directory missing, symlinked or not writable) — this session is the only record"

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
T_FETCH="${DEPLOY_TIMEOUT_FETCH:-5m}"    # git fetch (network; git has no timeout of its own)
T_META="${DEPLOY_TIMEOUT_META:-1m}"      # compose config / ps / logs
T_KILL="${DEPLOY_TIMEOUT_KILL_AFTER:-60s}"

log()  { echo "[deploy] $*"; }

# final_state: one line, always the last of a run that did not succeed —
# whether HEAD equals current-deploy.sha (what the backup-health probe and the
# Stage 2A verifier compare).
final_state() {
  local head marker checks
  FINAL_PRINTED=1
  head="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || echo unknown)"
  marker="$(cat "$STATE_DIR/current-deploy.sha" 2>/dev/null || echo none)"
  checks="check read-only: docker compose ps (in $APP_DIR/docker), curl -fsS $HEALTH_URL/api/readyz, tail -n 60 $DEPLOY_LOG"
  if [ "$head" = "$marker" ] && [ -z "$STACK_UNKNOWN" ]; then
    echo "[deploy] final state: HEAD=$head current-deploy.sha=$marker (settled)" >&2
  elif [ "$head" = "$marker" ]; then
    echo "[deploy] final state: HEAD=$head current-deploy.sha=$marker (HEAD settled — STACK STATE UNKNOWN: $STACK_UNKNOWN; $checks)" >&2
  else
    echo "[deploy] final state: HEAD=$head current-deploy.sha=$marker (DIFFERENT — the backup-health probe reports deployment-drift until a deployment completes${STACK_UNKNOWN:+; STACK STATE UNKNOWN: $STACK_UNKNOWN}; $checks)" >&2
  fi
}
# restore_head: HEAD back to the previous known-good commit, used when nothing
# running depends on the new one (before the stack stage). Never forces: a
# dirty tree or NO_AUTO_ROLLBACK=1 leaves HEAD as it is and says so.
restore_head() {
  local head
  [ -d "$APP_DIR/.git" ] || return 0
  head="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null)" || return 0
  { [ -n "$PREV_GOOD" ] && [ "$head" != "$PREV_GOOD" ]; } || return 0
  if [ "${NO_AUTO_ROLLBACK:-0}" = "1" ]; then echo "[deploy] NO_AUTO_ROLLBACK=1 — HEAD left at $head" >&2; return 0; fi
  if [ -n "$(git -C "$APP_DIR" status --porcelain 2>/dev/null)" ]; then
    echo "[deploy] working tree not clean — HEAD left at $head; by hand: git -C $APP_DIR checkout --detach $PREV_GOOD" >&2; return 0
  fi
  if git -C "$APP_DIR" -c advice.detachedHead=false checkout --quiet --detach "$PREV_GOOD" 2>/dev/null; then
    echo "[deploy] HEAD restored to the previous known-good commit $PREV_GOOD (nothing running uses $SHA)" >&2
  else
    echo "[deploy] could not restore HEAD to $PREV_GOOD — by hand: git -C $APP_DIR checkout --detach $PREV_GOOD" >&2
  fi
}
# fail: a failure before the checkout of this script is complete (preconditions,
# fetch, ancestry, dirty tree). The CI command has already checked the target
# out, so HEAD goes back to current-deploy.sha here too (review D-04).
fail() { echo "[deploy] ERROR: $*" >&2; restore_head; final_state; exit 1; }

# Least privilege: once the host provides the root-owned, allow-listed wrapper
# (ops/host/lcp-compose, through one sudoers rule) and this account is no longer
# in the docker group, every compose call goes through it; otherwise unchanged.
LCP_COMPOSE_WRAPPER="${LCP_COMPOSE_WRAPPER:-/usr/local/sbin/lcp-compose}"
if [ -x "$LCP_COMPOSE_WRAPPER" ] && ! id -Gn 2>/dev/null | tr ' ' '\n' | grep -qx docker; then
  COMPOSE=(sudo -n "$LCP_COMPOSE_WRAPPER")
else
  COMPOSE=(docker compose -f docker-compose.yml -f compose.vps.yml)
fi
# run_step <bound> <command…>: a bounded step (TERM at the bound, KILL
# T_KILL later; 124 = timed out). GNU timeout runs the step in its OWN process
# group, so the step runs as a background job whose pid is kept: a stop request
# to this script is forwarded to that group (on_stop) and the script waits for
# the step to end — the coordinator's locks are held until then (review D-01).
STEP_PID=""
run_step() {
  local b="$1" rc; shift
  timeout --kill-after="$T_KILL" "$b" "$@" &
  STEP_PID=$!
  wait "$STEP_PID"; rc=$?
  STEP_PID=""
  return "$rc"
}
# bcompose <bound> <compose args…>: a bounded compose step.
bcompose() { local b="$1"; shift; run_step "$b" "${COMPOSE[@]}" "$@"; }

step_failed() {  # <description> <exit status>
  if [ "$2" = 124 ] || [ "$2" = 137 ]; then echo "[deploy] ERROR: $1 TIMED OUT (bounded step, status $2)" >&2
  else echo "[deploy] ERROR: $1 failed (status $2)" >&2; fi
}

ROLLING_BACK=0
# stop_wait <pid>: on_stop waits for a stopped child without bash's `wait`
# builtin. In tests, `wait` there sometimes blocked for ever although the step
# had already ended (mostly when the step and this script were signalled at the
# same time), and the coordinator's locks stayed held. /proc is polled instead;
# a zombie counts as ended. Bounded by the step's KILL bound (GNU timeout also
# arms --kill-after when it is signalled itself) plus 5 s. STOP_WAIT_S is
# T_KILL in whole seconds, rounded up (N[.N][s|m|h|d]); any other value: 60.
STOP_WAIT_S=60
if [[ "$T_KILL" =~ ^([0-9]{1,6})(\.([0-9]{0,6})[0-9]*)?([smhd]?)$ ]]; then
  STOP_WAIT_F="${BASH_REMATCH[3]-}000000"
  case "${BASH_REMATCH[4]-}" in m) STOP_WAIT_S=60;; h) STOP_WAIT_S=3600;; d) STOP_WAIT_S=86400;; *) STOP_WAIT_S=1;; esac
  STOP_WAIT_S=$(( ((10#${BASH_REMATCH[1]} * 1000000 + 10#${STOP_WAIT_F:0:6}) * STOP_WAIT_S + 999999) / 1000000 ))
fi
stop_wait() {  # <pid>
  local n=0 st
  while [ "$n" -lt $(( (STOP_WAIT_S + 5) * 4 )) ]; do
    { IFS= read -r st < "/proc/$1/stat"; } 2>/dev/null || return 0   # ended and reaped
    st="${st##*) }"; case "${st%% *}" in Z|X) return 0;; esac         # ended, not yet reaped
    sleep 0.25; n=$((n + 1))
  done
}
on_stop() {  # <signal> <exit status>
  trap '' INT TERM HUP
  set +e
  echo "[deploy] ERROR: stop requested ($1) at stage '$STAGE' — stopping the running step" >&2
  if [ -n "$STEP_PID" ]; then
    kill -TERM -- "-$STEP_PID" 2>/dev/null; kill -TERM "$STEP_PID" 2>/dev/null
    stop_wait "$STEP_PID"                 # timeout escalates to KILL after T_KILL
  fi
  # A stop in the instant between starting a step and recording its pid
  # (review RR-02): stop every other child of this shell, and wait for it —
  # never the log writer (tee ignores TERM anyway).
  local kid
  if command -v pgrep >/dev/null 2>&1; then
    for kid in $(pgrep -P $$ 2>/dev/null); do [ "$kid" = "$TEE_PID" ] && continue; kill -TERM -- "-$kid" 2>/dev/null; kill -TERM "$kid" 2>/dev/null; done
    for kid in $(pgrep -P $$ 2>/dev/null); do [ "$kid" = "$TEE_PID" ] && continue; stop_wait "$kid"; done
  fi
  if [ "$ROLLING_BACK" = 1 ]; then
    STACK_UNKNOWN="the stop came during the automatic rollback to $PREV_GOOD"
    echo "[deploy] the stop came during the automatic rollback to $PREV_GOOD — the stack may be partly rolled back; finish with a normal deploy of $PREV_GOOD" >&2
  else
    case "$STAGE" in
      pre|checkout) restore_head;;
      images) restore_head
              echo "[deploy] nothing running was touched; the :latest image tags may already point at images built from $SHA — the next deployment rebuilds both" >&2;;
      stack)  STACK_UNKNOWN="the stop came while the stack was being (re)started"
              echo "[deploy] the stack was being (re)started: HEAD is left at $SHA on purpose (containers may already run parts of it); current-deploy.sha still names ${PREV_GOOD:-none} — finish with a normal deploy (of $SHA, or of ${PREV_GOOD:-the previous commit})" >&2;;
    esac
  fi
  final_state
  exit "$2"
}
trap 'on_stop TERM 143' TERM
trap 'on_stop INT 130' INT
trap 'on_stop HUP 129' HUP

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
# Bounded (review D-02): the whole run holds the host-wide build lock, and git
# has no network timeout of its own.
run_step "$T_FETCH" git fetch --quiet origin "refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" \
  || { rc=$?; step_failed "fetch origin/$BRANCH" "$rc"; fail "fetch of origin/$BRANCH failed"; }

git cat-file -e "${SHA}^{commit}" 2>/dev/null || fail "commit $SHA not found after fetch"
git merge-base --is-ancestor "$SHA" "origin/$BRANCH" \
  || fail "commit $SHA is not on origin/$BRANCH — refusing to deploy"

dirty="$(git status --porcelain)"
[ -z "$dirty" ] || fail "working tree is unexpectedly dirty:\n$dirty"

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

deploy_failed() {  # <reason>
  trap - ERR
  echo "[deploy] ERROR: deployment of $SHA FAILED at stage '$STAGE': $1" >&2
  if [ "$STAGE" = stack ]; then
    bcompose "$T_META" ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}' >&2 || true
    bcompose "$T_META" logs --tail 25 api web >&2 || true
  fi
  if [ "${NO_AUTO_ROLLBACK:-0}" = "1" ]; then
    echo "[deploy] NO_AUTO_ROLLBACK=1 — nothing undone (HEAD stays at $SHA) — manual intervention required" >&2
    final_state; exit 1
  fi
  if [ -z "$PREV_GOOD" ] || [ "$PREV_GOOD" = "$SHA" ]; then
    echo "[deploy] no previous known-good commit recorded — manual intervention required" >&2
    echo "[deploy] manual rollback: bash docker/scripts/deploy-vps.sh <known-good-sha> $BRANCH" >&2
    final_state; exit 1
  fi
  cd "$APP_DIR"
  if [ "$STAGE" = checkout ]; then
    git -c advice.detachedHead=false checkout --quiet --detach "$PREV_GOOD"
    echo "[deploy] nothing was built or started: checkout restored to $PREV_GOOD (running stack unchanged) — deployment of $SHA still FAILED" >&2
    final_state; exit 1
  fi
  # Set before the checkout (review RR-03): a stop from here on is a stop during the rollback.
  ROLLING_BACK=1
  git -c advice.detachedHead=false checkout --quiet --detach "$PREV_GOOD"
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
    STACK_UNKNOWN="the rollback to $PREV_GOOD failed or is unhealthy"
    echo "[deploy] rollback to $PREV_GOOD ALSO failed or unhealthy — manual intervention required" >&2
  fi
  final_state; exit 1
}

# ── 3. Compose safety guard: only api + postgres + web may resolve ──────────
# postgres is the bundled development database (profile local-db, internal
# network only, data in the named pgdata volume — never deleted by this
# script). Redis and every other optional service must not resolve.
cd docker
svc_out="$(mktemp)"
bcompose "$T_META" config --services > "$svc_out" || { rc=$?; rm -f "$svc_out"; step_failed "compose config" "$rc"; deploy_failed "compose config failed"; }
services="$(sort "$svc_out" | tr '\n' ' ' | sed 's/ $//')"; rm -f "$svc_out"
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
# change of the image therefore stops here — with the running api untouched —
# until the one-time ownership migration of the volume has been performed
# (owner procedure; docs/VPS_COORDINATION_AND_HARDENING.md, "UID change").
log "verifying the object volume is owned and writable by the api image's app user"
bcompose "$T_RUN" run --rm --no-deps --entrypoint "" api \
  sh -c 'test -d /data/objects && test -O /data/objects && test -w /data/objects' \
  || { rc=$?; step_failed "object volume ownership check" "$rc"; deploy_failed "object root /data/objects is not owned/writable by the api image's app user — migrate the volume's ownership first (owner procedure)"; }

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
  bcompose "$T_META" ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}' || true
  log "deployed $SHA successfully"
  exit 0
fi

# ── 6. Failure path: report, attempt one rollback, still exit non-zero ──────
echo "[deploy] ERROR: health checks FAILED for $SHA" >&2
deploy_failed "health checks failed"
