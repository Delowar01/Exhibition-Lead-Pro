#!/bin/bash
# =============================================================================
# Acceptance tests: LCP integration with the shared-VPS coordinator vps-op v3,
# against a TEST DOUBLE (docker/scripts/test/vps-op-double/vps-op) — NOT the real
# coordinator. The double follows the integration contract
# LCP_VPS_OP_V3_INTEGRATION_CONTRACT_20261130.md only.
# =============================================================================
# * The guard hard-codes /usr/local/sbin/vps-op: the suite re-executes itself in a
#   PRIVATE mount namespace (unshare -m) and bind-mounts a directory holding the
#   double there. Nothing outside that namespace sees it. Needs root.
# * deploy-vps.sh runs unchanged from this tree against a throwaway git origin
#   (C1 deployed, C2 candidate) with stub docker / curl — the real deploy body never
#   touches Docker. The workflow's own `run:` block runs with a stub `ssh` that
#   executes the remote command string locally.
# * Lock files live in a private VPS_OP_LOCKDIR; a fixed clock (12:00 UTC) keeps the
#   protected-period tests deterministic; VPS_OP_DOUBLE_WAIT_CAP_S caps the waits.
# * Stop requests are tested under BOTH stop models of the double (VPS_OP_DOUBLE_STOP=
#   group: the whole process group of the command is signalled, the default; child: only
#   the direct child) — the real behaviour is host test H-04b. S14 adds a stop stress under
#   children-first (the command's children, then the command — a v3 r2 build operation's order).
#   LCP_TEST_STOP_STRESS_N sets its stops per path (default 12).
#   bash docker/scripts/test/vps-op-v3.test.sh
# =============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(cd "$HERE/.." && pwd)"; ROOT="$(cd "$SCRIPTS/../.." && pwd)"
DEPLOY="${LCP_TEST_DEPLOY_SCRIPT:-$SCRIPTS/deploy-vps.sh}"
BACKUP="${LCP_TEST_BACKUP_SCRIPT:-$SCRIPTS/backup-postgres.sh}"
WF="$ROOT/.github/workflows/deploy-dev-vps.yml"
[ "$(id -u)" = 0 ] || { echo "SKIP: needs root (private mount namespace)"; exit 0; }
if [ -z "${LCP_V3_IN_NS:-}" ]; then
  NS_SBIN="$(mktemp -d "${TMPDIR:-/tmp}/lcp-v3-sbin.XXXXXX")"
  cp "$HERE/vps-op-double/vps-op" "$NS_SBIN/vps-op"; chmod 755 "$NS_SBIN/vps-op"
  unshare --mount --propagation private env LCP_V3_IN_NS=1 NS_SBIN="$NS_SBIN" bash -c 'mount --bind "$NS_SBIN" /usr/local/sbin && exec bash "$0" "$@"' "$0" "$@"; rc=$?
  rm -rf "$NS_SBIN"; exit "$rc"
fi
[ -x /usr/local/sbin/vps-op ] && grep -q 'TEST DOUBLE' /usr/local/sbin/vps-op || { echo "FATAL: the double is not mounted"; exit 2; }

T="$(mktemp -d "${TMPDIR:-/tmp}/lcp-v3-test.XXXXXX")"; trap 'rm -rf "$T"' EXIT
pass=0; failn=0
ok()  { pass=$((pass + 1)); echo "PASS $1"; }
bad() { failn=$((failn + 1)); echo "FAIL $1${2:+ — $2}"; }
t()   { local d="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$d"; else bad "$d"; fi; }
tv()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }

mkdir -p "$T/lock" "$T/bin" "$T/env" "$T/backups"
for f in host build lcp cs web erp po marcom; do : > "$T/lock/vps-$f.lock"; done; chmod 644 "$T/lock"/*
export VPS_OP_LOCKDIR="$T/lock" VPS_OP_DOUBLE_JOURNAL="$T/journal" VPS_OP_DOUBLE_POLL_S=1 VPS_OP_DOUBLE_NOW=12:00
export STUB_CALLS="$T/calls.log" STUB_APP="$T/app" REAL_GIT="$(command -v git)"

cat > "$T/bin/docker" <<'STUB'
#!/bin/bash
echo "docker $*" >> "$STUB_CALLS"
head="$("$REAL_GIT" -C "$STUB_APP" rev-parse HEAD 2>/dev/null)"
case "$*" in
  *" config --format json") cat "$STUB_CONFIG_JSON";;
  *" config --no-interpolate --no-normalize --no-path-resolution --format json") printf '{"services":{"api":{"env_file":[{"path":".env","required":true}]}}}\n';;
  *" config --services"*) [ "${STUB_HANG_CONFIG:-0}" = 1 ] && exec sleep 3017
                          printf 'api\npostgres\nweb\n'; [ "${STUB_EXTRA_SERVICE:-0}" = 1 ] && echo redis; exit 0;;
  *" build api"*) [ -n "${STUB_HANG_BUILD_SHA:-}" ] && [ "$head" = "$STUB_HANG_BUILD_SHA" ] && exec sleep 3017
                  [ -n "${STUB_BUILD_SLEEP:-}" ] && sleep "$STUB_BUILD_SLEEP"; exit 0;;
  *" build web"*) [ -n "${STUB_FAIL_WEB_SHA:-}" ] && [ "$head" = "$STUB_FAIL_WEB_SHA" ] && exit 1
                  [ -n "${STUB_BUILD_SLEEP:-}" ] && sleep "$STUB_BUILD_SLEEP"; exit 0;;
  *" up -d --no-deps api web"*) [ -n "${STUB_HANG_UP_SHA:-}" ] && [ "$head" = "$STUB_HANG_UP_SHA" ] && exec sleep 3017; exit 0;;
  *" build "*) [ -n "${STUB_BUILD_SLEEP:-}" ] && sleep "$STUB_BUILD_SLEEP"; exit 0;;
  *"test -O /data/objects"*) [ "${STUB_OWNER_FAIL:-0}" = 1 ] && exit 1; exit 0;;
  *" run --rm"*|*" up "*|*" logs "*) exit 0;;
  *"ps --status running postgres"*) echo "card-scanner-pro-postgres-1";;
  *" ps "*) echo "NAME STATUS PORTS";;
  *"exec -T postgres sh -c"*) echo "-- PostgreSQL database dump"; head -c 4096 /dev/urandom | base64 | sed 's/^/-- /'; [ -n "${STUB_DUMP_SLEEP:-}" ] && sleep "$STUB_DUMP_SLEEP"; echo "-- PostgreSQL database dump complete";;
  *) echo "docker stub: unhandled: $*" >&2; exit 97;;
esac
STUB
cat > "$T/bin/curl" <<'STUB'
#!/bin/bash
echo "curl $*" >> "$STUB_CALLS"
[ -n "${STUB_HEALTH_SLEEP:-}" ] && sleep "$STUB_HEALTH_SLEEP"
head="$("$REAL_GIT" -C "$STUB_APP" rev-parse HEAD 2>/dev/null)"
[ -n "${BAD_SHA:-}" ] && [ "$head" = "$BAD_SHA" ] && exit 22
[ "${STUB_UNHEALTHY_ALL:-0}" = 1 ] && exit 22
exit 0
STUB
# ssh stub for the workflow's run block: runs the remote command string locally, like the login shell would.
cat > "$T/bin/ssh" <<'STUB'
#!/bin/bash
cmd="${!#}"; echo "ssh-remote $cmd" >> "$STUB_CALLS"
exec bash -c "$cmd"
STUB
chmod 755 "$T/bin/docker" "$T/bin/curl" "$T/bin/ssh"

G() { git -c user.name=lcp-test -c user.email=lcp-test@example.invalid -c init.defaultBranch=develop "$@"; }
G init -q --bare "$T/origin.git"; G init -q "$T/seed"; mkdir -p "$T/seed/docker/scripts"
printf 'docker/.env\n' > "$T/seed/.gitignore"; printf 'name: card-scanner-pro\n' > "$T/seed/docker/docker-compose.yml"; printf 'services: {}\n' > "$T/seed/docker/compose.vps.yml"
printf 'FROM scratch\n' > "$T/seed/docker/Dockerfile.api"; printf 'FROM scratch\n' > "$T/seed/docker/Dockerfile.web"
cp "$DEPLOY" "$T/seed/docker/scripts/deploy-vps.sh"     # the candidate commits carry THIS tree's deploy-vps.sh (the CI command runs the checked-out one)
G -C "$T/seed" add -A; G -C "$T/seed" commit -qm C1; C1="$(G -C "$T/seed" rev-parse HEAD)"
echo v2 > "$T/seed/docker/marker"; G -C "$T/seed" add -A; G -C "$T/seed" commit -qm C2; C2="$(G -C "$T/seed" rev-parse HEAD)"
G -C "$T/seed" push -q "$T/origin.git" HEAD:refs/heads/develop
G clone -q "$T/origin.git" "$T/app"
umask 077; printf 'COMPOSE_PROFILES=local-db\n' > "$T/env/.env"; umask 022; ln -s "$T/env/.env" "$T/app/docker/.env"

reset() { G -C "$T/app" -c advice.detachedHead=false checkout -q --detach "$C1"; echo "$C1" > "$T/env/current-deploy.sha"; rm -f "$T/env/previous-deploy.sh"* "$T/env/previous-deploy.sha"; : > "$STUB_CALLS"; : > "$T/journal"; }
head_now() { G -C "$T/app" rev-parse HEAD; }
marker() { cat "$T/env/current-deploy.sha"; }
nd() { grep -c '^docker ' "$STUB_CALLS"; }
unchanged() { [ "$(head_now)" = "$C1" ] && [ "$(marker)" = "$C1" ] && [ "$(nd)" = 0 ]; }
locks_free() { local f; for f in "$T/lock"/vps-*.lock; do flock -n -x "$f" true || return 1; done; }
OUT=""; RC=0
dep() { OUT="$(cd "$T/app" && env "$@" PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 bash docker/scripts/deploy-vps.sh "${SHA_ARG:-$C2}" develop 2>&1 </dev/null)"; RC=$?; }
hold() {  # hold <seconds> <vps-op args…>: a concurrent operation holding locks (harmless body: sleep)
  local s="$1"; shift; ( /usr/local/sbin/vps-op "$@" -- sleep "$s" >/dev/null 2>&1 & echo $! > "$T/hold.pid" ); sleep 0.6
}
unhold() { kill "$(cat "$T/hold.pid")" 2>/dev/null; wait 2>/dev/null; sleep 0.3; }

echo "== G. guard v2 in deploy-vps.sh (contract §2, §14 probes)"
reset; dep
tv "G1 plain run: the guard re-runs the script under vps-op lcp build; deploy succeeds" "0 $C2 $C2" "$RC $(head_now) $(marker)"
tv "G1 journal: start project=lcp kind=build user=root cmd=bash:deploy-vps.sh … end rc=0" "1 1" "$(grep -c 'start project=lcp kind=build user=root cmd=bash:deploy-vps.sh' "$T/journal") $(grep -c 'end project=lcp kind=build user=root cmd=bash:deploy-vps.sh rc=0' "$T/journal")"
t  "G1 lock order: host → lcp → build were all free again afterwards" locks_free
reset; dep VPS_OP_LOCKDIR=/run/vps-op-test-nolocks
tv "G2 E1 engagement (missing lock dir): rc 70 before the body" 70 "$RC"; t "G2 nothing changed" unchanged
reset; hold 5 lcp light; dep; unhold
tv "G3 a second LCP operation is running: 75 at once" 75 "$RC"; t "G3 nothing changed" unchanged
reset; hold 5 lcp light; dep VPS_OP_ACTIVE=lcp:build; unhold
tv "G4 forged VPS_OP_ACTIVE: no bypass (normal locking → 75 while LCP is busy)" 75 "$RC"; t "G4 nothing changed" unchanged
reset; dep VPS_OP_BYPASS=1 VPS_OP_DOUBLE_USER=leadpro
tv "G5 VPS_OP_BYPASS as leadpro: 64" 64 "$RC"; t "G5 nothing changed" unchanged
reset; OUT="$(cd "$T/env" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" bash -s "$C2" develop < "$DEPLOY" 2>&1)"; RC=$?
tv "G6 streamed over stdin without a wrapper: 64" 64 "$RC"; t "G6 nothing changed" unchanged
t  "G6 the refusal names the wrapper form" grep -q 'wrap it: vps-op lcp build -- bash -s' <<<"$OUT"
reset; hold 3 cs build; s0=$(date +%s); dep VPS_OP_BUILD_WAIT=10; s1=$(date +%s); unhold
tv "G7 serialized behind another project's build (cs): waited, then deployed" "0 $C2" "$RC $(marker)"
t  "G7 it really waited for the build lock (≥ 2 s)" test $((s1 - s0)) -ge 2
reset; hold 6 cs build; dep VPS_OP_BUILD_WAIT=1; unhold
tv "G7b build lock not free within the wait: 75" 75 "$RC"; t "G7b nothing changed" unchanged
reset; dep VPS_OP_BUILD_MIN_MEM_MB=999999 VPS_OP_BUILD_WAIT=2
tv "G8 admission refusal (VPS_OP_BUILD_MIN_MEM_MB=999999): 75" 75 "$RC"; t "G8 nothing changed" unchanged
reset; dep VPS_OP_BLACKOUT=00:00-23:59
tv "G9 protected period (VPS_OP_BLACKOUT=00:00-23:59): 75" 75 "$RC"; t "G9 nothing changed" unchanged
reset; dep VPS_OP_DOUBLE_NOW=04:05
tv "G9b default protected period 04:15-05:15: a start at 04:05 would run into it (estimate 15 min) → 75" 75 "$RC"
reset
( cd "$T/app" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 STUB_BUILD_SLEEP=4 bash docker/scripts/deploy-vps.sh "$C2" develop >"$T/g10.out" 2>&1 </dev/null; echo $? > "$T/g10.rc" ) &
for _ in $(seq 1 80); do grep -q ' build ' "$STUB_CALLS" 2>/dev/null && break; sleep 0.1; done
VP="$(pgrep -f '/usr/local/sbin/vps-op lcp build -- /bin/bash docker/scripts/deploy-vps.sh' | head -1)"
kill -TERM "$VP" 2>/dev/null; wait
t  "G10 TERM to vps-op: the deployment stopped and exited non-zero" bash -c '[ "$(cat "$1")" != 0 ]' _ "$T/g10.rc"
t  "G10 TERM: every lock released, no orphan deploy-vps.sh process and no orphan compose step (the stub build's sleep)" bash -c 'for f in "$1"/vps-*.lock; do flock -n -x "$f" true || exit 1; done; ! pgrep -f "bash docker/scripts/deploy-vps.sh $2" >/dev/null && ! pgrep -xf "sleep 4" >/dev/null' _ "$T/lock" "$C2"
t  "G11 the journal holds no command content (no SHA, no branch, no path)" bash -c '! grep -qE "$1|$2|develop|$3" "$4"' _ "$C1" "$C2" "$T/app" "$T/journal"
reset; OUT="$(cd "$T/app" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 /usr/local/sbin/vps-op lcp build -- bash docker/scripts/deploy-vps.sh "$C2" develop 2>&1 </dev/null)"; RC=$?
tv "G12 inside an LCP build operation: the guard runs the body directly (one acquisition)" "0 1 0" "$RC $(grep -c 'start project=lcp kind=build' "$T/journal") $(grep -c 'nested=direct' "$T/journal")"
reset; OUT="$(cd "$T/app" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 /usr/local/sbin/vps-op lcp light -- bash docker/scripts/deploy-vps.sh "$C2" develop 2>&1 </dev/null)"; RC=$?
tv "G13 inside an LCP light operation: the guard upgrades (build lock only) and deploys" "0 1" "$RC $(grep -c 'kind=build .*nested=upgrade' "$T/journal")"
reset; OUT="$(cd "$T/app" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" /usr/local/sbin/vps-op cs light -- bash docker/scripts/deploy-vps.sh "$C2" develop 2>&1 </dev/null)"; RC=$?
tv "G14 inside another project's operation (cs): 64" 64 "$RC"; t "G14 nothing changed" unchanged
reset; dep BAD_SHA="$C2"
tv "G15 health fails inside the build lock: automatic rollback to C1, exit 1, markers kept" "1 $C1 $C1" "$RC $(head_now) $(marker)"
tv "G15 one coordinated operation for deploy + rollback (one start, end rc=1), 4 builds" "1 1 4" "$(grep -c 'start project=lcp kind=build' "$T/journal") $(grep -c 'end project=lcp kind=build .*rc=1' "$T/journal") $(grep -c ' build ' "$STUB_CALLS")"
t  "G15 locks free after the failed deploy" locks_free
reset; dep STUB_OWNER_FAIL=1
tv "G17 image user does not own /data/objects (uid change without migration): exit 1, the new images never started, back to C1" "1 $C1 $C1 1" "$RC $(head_now) $(marker) $(grep -c "rollback to $C1 is healthy" <<<"$OUT")"
t  "G17 no 'up' before the ownership check failed (every 'up' belongs to the rollback)" bash -c 'o="$(grep -n "test -O /data/objects" "$1" | head -1 | cut -d: -f1)"; u="$(grep -n " up " "$1" | head -1 | cut -d: -f1)"; [ -n "$o" ] && [ -n "$u" ] && [ "$o" -lt "$u" ]' _ "$STUB_CALLS"
t  "G17 locks free afterwards" locks_free
reset; dep
t  "G16 no stdout/stderr line from the coordinator or the guard before the deploy's own first line" bash -c '[[ "$(head -1 <<<"$1")" =~ ^\[deploy\]\ [0-9T:-]+Z\ start\ $2\ \(develop\)$ ]]' _ "$OUT" "$C2"

echo "== F. bounded steps and one failure path (review F-09), inside the build lock"
TO=(DEPLOY_TIMEOUT_BUILD_API=2s DEPLOY_TIMEOUT_BUILD_WEB=2s DEPLOY_TIMEOUT_RUN=2s DEPLOY_TIMEOUT_UP=2s DEPLOY_TIMEOUT_KILL_AFTER=1s)
reset; s0=$(date +%s); dep "${TO[@]}" STUB_HANG_BUILD_SHA="$C2"; s1=$(date +%s)
tv "F1 a hung api build is TERMinated by its bound and rolled back: exit 1, HEAD / marker back to C1" "1 $C1 $C1" "$RC $(head_now) $(marker)"
t  "F1 reported as a timeout, rollback healthy" bash -c 'grep -q "build api TIMED OUT" <<<"$1" && grep -q "rollback to $2 is healthy" <<<"$1"' _ "$OUT" "$C1"
t  "F1 the lock hold was bounded (< 30 s here, not the 3017 s hang)" test $((s1 - s0)) -lt 30
t  "F1 locks free, no stray build process" bash -c 'for f in "$1"/vps-*.lock; do flock -n -x "$f" true || exit 1; done; ! pgrep -xf "sleep 3017" >/dev/null' _ "$T/lock"
reset; dep STUB_FAIL_WEB_SHA="$C2"
tv "F2 web build fails AFTER the api image was rebuilt: rollback rebuilds the previous images (:latest = running again)" "1 $C1 4" "$RC $(head_now) $(grep -c ' build ' "$STUB_CALLS")"
reset; dep "${TO[@]}" STUB_HANG_UP_SHA="$C2"
tv "F3 a hung 'up api web' (stack touched) is bounded and rolled back" "1 $C1 $C1 1" "$RC $(head_now) $(marker) $(grep -c 'api/web up TIMED OUT' <<<"$OUT")"
reset; dep STUB_EXTRA_SERVICE=1
tv "F4 failure before any build (service guard): only HEAD restored, no build, no up" "1 $C1 0 0" "$RC $(head_now) $(grep -c ' build ' "$STUB_CALLS") $(grep -c ' up ' "$STUB_CALLS")"
reset; dep STUB_FAIL_WEB_SHA="$C2" NO_AUTO_ROLLBACK=1
tv "F5 NO_AUTO_ROLLBACK=1 keeps the old behaviour (nothing undone, exit 1)" "1 $C2 $C1" "$RC $(head_now) $(marker)"

echo "== P. a lost SSH session does not cut the deploy in half (review F-12)"
printf 'SESSION_SECRET=SENTINEL-not-for-logs-7f3a\n' >> "$T/env/.env"
drop() {  # deploy with stdout/stderr into a reader that goes away after 120 bytes (the dead SSH channel)
  ( cd "$T/app" && env "$@" PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 STUB_BUILD_SLEEP=1 \
      bash docker/scripts/deploy-vps.sh "$C2" develop </dev/null 2>&1; echo $? > "$T/drop.rc" ) | head -c 120 > "$T/drop.seen"
  sleep 1
}
reset; rm -f "$T/env/deploy.log"*; drop
tv "P1 channel gone after 120 bytes: the deploy still completed (marker C2, exit 0)" "$C2 0" "$(marker) $(cat "$T/drop.rc")"
t  "P1 the host log holds the whole run, through 'deployed … successfully'" grep -q "deployed $C2 successfully" "$T/env/deploy.log"
tv "P1 the host log is private (600) and holds no env file content" "600 0" "$(stat -c %a "$T/env/deploy.log") $(grep -c 'SENTINEL-not-for-logs' "$T/env/deploy.log")"
reset; drop BAD_SHA="$C2"
tv "P2 channel gone + unhealthy deploy: the rollback still ran to the end (HEAD C1, exit 1)" "$C1 1" "$(head_now) $(cat "$T/drop.rc")"
t  "P2 the host log shows the completed rollback" grep -q "rollback to $C1 is healthy" "$T/env/deploy.log"
reset; head -c 5300000 /dev/zero > "$T/env/deploy.log"; dep
tv "P3 the host log is rotated above 5 MiB (one previous file kept)" "1 1" "$([ -f "$T/env/deploy.log.1" ] && echo 1) $([ "$(stat -c %s "$T/env/deploy.log")" -lt 100000 ] && echo 1)"
reset; ln -sf /etc/hostname "$T/env/deploy.log"; dep
tv "P4 a symlinked log path is never written through (deploy still runs, target untouched)" "0 1" "$RC $([ "$(cat /etc/hostname | wc -c)" -lt 1000 ] && echo 1)"
reset; ln -sf /etc/hostname "$T/env/deploy.log"; drop
tv "P5 no host log possible (symlinked path) + channel gone: the deploy still completed (writes never fail)" "$C2 0" "$(marker) $(cat "$T/drop.rc")"
rm -f "$T/env/deploy.log"

echo "== W. the workflow's own run block (stub ssh runs the remote command locally)"
RUNBLOCK="$(python3 -c 'import sys,yaml; d=yaml.safe_load(open(sys.argv[1])); print([s for s in d["jobs"]["deploy"]["steps"] if s.get("name","").startswith("Deploy exact commit")][0]["run"])' "$WF")"
wf() { OUT="$(env "$@" PATH="$T/bin:$PATH" GITHUB_SHA="${SHA_ARG:-$C2}" VPS_HOST=vps.invalid VPS_PORT=22 VPS_USER=leadpro VPS_DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 bash -c "$RUNBLOCK" 2>&1)"; RC=$?; }
reset; wf
tv "W1 granted: the whole command ran under vps-op lcp build; deployed C2" "0 $C2 $C2" "$RC $(head_now) $(marker)"
tv "W1 one coordinated operation (cmd=bash); the guard proved it with verify and started no second operation" "1 1" "$(grep -c 'start project=lcp kind=build user=root cmd=bash ' "$T/journal") $(grep -c 'start project=' "$T/journal")"
t  "W1 VPS_OP_BUILD_WAIT=900 is the only vps-op variable in the remote command" bash -c 'c="$(grep "^ssh-remote" "$1" | head -1)"; [ "$(grep -oE "VPS_OP_[A-Z_]+(=[^ ]*)?" <<<"$c" | sort -u | tr "\n" " ")" = "VPS_OP_BUILD_WAIT=900 " ]' _ "$STUB_CALLS"
reset; hold 5 lcp light; wf; unhold
tv "W2 another LCP operation: 75, 'retry later', HEAD = current-deploy.sha (nothing changed)" "75 1" "$RC $(grep -c 'NOTHING was changed — retry later' <<<"$OUT")"; t "W2 nothing changed" unchanged
reset; hold 6 cs build; wf VPS_OP_DOUBLE_WAIT_CAP_S=1; unhold
tv "W3 build lock busy (another project builds): 75, HEAD unchanged" "75 $C1 $C1" "$RC $(head_now) $(marker)"
reset; wf VPS_OP_DOUBLE_MEMAVAIL_MB=1000 VPS_OP_DOUBLE_WAIT_CAP_S=2
tv "W4 admission refused (MemAvailable): 75, HEAD unchanged" "75 $C1 $C1" "$RC $(head_now) $(marker)"
reset; wf VPS_OP_DOUBLE_NOW=04:30
tv "W5 protected period: 75, HEAD unchanged (the 04:30 backup-health probe sees no drift)" "75 $C1 $C1" "$RC $(head_now) $(marker)"
reset; wf VPS_OP_LOCKDIR=/run/vps-op-test-nolocks
tv "W6 lock file missing: 70 → hard failure, nothing changed" "70 1 $C1" "$RC $(grep -c 'infrastructure problem' <<<"$OUT") $(head_now)"
reset; wf VPS_OP_DOUBLE_USER=nobody
tv "W7 identity refused: 64 → hard failure, nothing changed" "64 1 $C1" "$RC $(grep -c 'do not retry blindly' <<<"$OUT") $(head_now)"
reset; wf BAD_SHA="$C2"
tv "W8 unhealthy deploy: the job fails with the deploy's own status, rollback done, final state reported" "1 $C1 1 1" "$RC $(head_now) $(grep -c '^\[deploy\] final state' <<<"$OUT") $(grep -c "final state: HEAD=$C1 current-deploy.sha=$C1 (settled)" <<<"$OUT")"

echo "== S. a stop request reaches the running step; a stop or an early failure never leaves HEAD moved silently (review D-01, D-02, D-04, D-05, D-06)"
# git shim: transparent, except that it can hang deploy-vps.sh's OWN fetch (explicit refspec form) — never the CI one.
cat > "$T/bin/git" <<'STUB'
#!/bin/bash
if [ -n "${STUB_HANG_SCRIPT_FETCH:-}" ]; then
  for a in "$@"; do [ "$a" = "refs/heads/develop:refs/remotes/origin/develop" ] && exec sleep 3018; done
fi
if [ -n "${STUB_FAIL_CHECKOUT_SHA:-}" ] && [[ " $* " == *" checkout "* ]]; then
  for a in "$@"; do [ "$a" = "$STUB_FAIL_CHECKOUT_SHA" ] && { echo "git shim: checkout refused" >&2; exit 1; }; done
fi
exec "$REAL_GIT" "$@"
STUB
chmod 755 "$T/bin/git"
# stop_run <manual|ci> <group|child> <step cmdline to wait for> [env…]: start a deploy, wait until the step runs,
# TERM the coordinator; record whether a step process was still alive and the locks held when the coordinator exited.
stop_run() {
  local how="$1" model="$2" step="$3" pat; shift 3
  if [ "$how" = manual ]; then
    ( cd "$T/app" && env "$@" VPS_OP_DOUBLE_STOP="$model" PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 bash docker/scripts/deploy-vps.sh "$C2" develop >"$T/s.out" 2>&1 </dev/null; echo $? > "$T/s.rc" ) &
    pat='^/bin/bash /usr/local/sbin/vps-op lcp build -- /bin/bash docker/scripts/deploy-vps.sh'
  else
    ( env "$@" VPS_OP_DOUBLE_STOP="$model" PATH="$T/bin:$PATH" GITHUB_SHA="$C2" VPS_HOST=vps.invalid VPS_PORT=22 VPS_USER=leadpro VPS_DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 bash -c "$RUNBLOCK" >"$T/s.out" 2>&1; echo $? > "$T/s.rc" ) &
    pat='^/bin/bash /usr/local/sbin/vps-op lcp build -- bash -c'   # the coordinator itself, not the shells whose text names it
  fi
  for _ in $(seq 1 150); do pgrep -xf "$step" >/dev/null && break; sleep 0.1; done
  local vp n=0; vp="$(pgrep -o -f "$pat.*$C2")"
  kill -TERM "$vp" 2>/dev/null
  while kill -0 "$vp" 2>/dev/null && [ "$n" -lt 400 ]; do sleep 0.05; n=$((n + 1)); done
  STEP_AT_EXIT="$(pgrep -xf 'sleep 301[78]' >/dev/null && echo alive || echo gone)"
  if kill -0 "$vp" 2>/dev/null; then   # still running 20 s after the stop: a deadlock — record it, then clean up this run's processes only
    VP_ENDED=no; LOCKS_AFTER="$(locks_free && echo free || echo HELD)"
    pkill -9 -f "deploy-vps.sh $C2" 2>/dev/null; pkill -9 -f "tee -p -a $T/" 2>/dev/null; pkill -9 -xf 'sleep 301[78]' 2>/dev/null
  else VP_ENDED=yes; fi
  VP_END_S=$((n / 20))
  wait; [ "$VP_ENDED" = no ] || LOCKS_AFTER="$(locks_free && echo free || echo held)"; RC="$(cat "$T/s.rc" 2>/dev/null)"; OUT="$(cat "$T/s.out")"
  pkill -xf 'sleep 301[78]' 2>/dev/null; sleep 0.2
}
for m in group child; do
  reset; stop_run manual "$m" 'sleep 3017' STUB_HANG_BUILD_SHA="$C2"
  tv "S1 [$m] manual deploy, TERM to vps-op during a build: the step is stopped before the coordinator ends, locks free, HEAD back at C1, exit 143" \
     "gone free $C1 $C1 143 1" "$STEP_AT_EXIT $LOCKS_AFTER $(head_now) $(marker) $RC $(grep -c "stop requested (TERM) at stage 'images'" <<<"$OUT")"
  reset; stop_run ci "$m" 'sleep 3017' STUB_HANG_BUILD_SHA="$C2"
  tv "S2 [$m] CI command, TERM to vps-op during a build: step stopped, locks free, the CI checkout undone (HEAD = current-deploy.sha = C1)" \
     "gone free $C1 $C1 1" "$STEP_AT_EXIT $LOCKS_AFTER $(head_now) $(marker) $(grep -c "final state: HEAD=$C1 current-deploy.sha=$C1 (settled)" <<<"$OUT")"
  reset; stop_run ci "$m" 'sleep 3017' STUB_HANG_UP_SHA="$C2"
  tv "S3 [$m] TERM during 'up api web' (stack touched): step stopped, HEAD left at C2 on purpose and reported as such (marker C1)" \
     "gone free $C2 $C1 1" "$STEP_AT_EXIT $LOCKS_AFTER $(head_now) $(marker) $(grep -c "final state: HEAD=$C2 current-deploy.sha=$C1 (DIFFERENT" <<<"$OUT")"
  reset; stop_run ci "$m" 'sleep 3018' STUB_HANG_SCRIPT_FETCH=1
  tv "S4 [$m] TERM during deploy-vps.sh's own fetch: the fetch is stopped, the CI checkout undone (C1)" \
     "gone free $C1 $C1" "$STEP_AT_EXIT $LOCKS_AFTER $(head_now) $(marker)"
done
for m in group child; do   # review RR-01: a stop while a REDIRECTED step runs (bash parks the log pipe on a saved fd)
  reset; rm -f "$T/env/deploy.log"*; stop_run manual "$m" 'sleep 3017' STUB_HANG_CONFIG=1
  tv "S8 [$m] TERM during 'config --services > file': the coordinator ends within 15 s, step stopped, locks free, HEAD C1, exit 143, final state in the host log" \
     "yes 1 gone free $C1 143 1" "$VP_ENDED $([ "$VP_END_S" -le 15 ] && echo 1) $STEP_AT_EXIT $LOCKS_AFTER $(head_now) $RC $(grep -c '^\[deploy\] final state' "$T/env/deploy.log" 2>/dev/null)"
  reset; stop_run manual "$m" 'sleep 3017' STUB_FAIL_WEB_SHA="$C2" STUB_HANG_BUILD_SHA="$C1"
  tv "S9 [$m] TERM during a rollback build (>&2): ends within 15 s, step stopped, locks free, exit 143, the stack state reported as unknown (never 'settled')" \
     "yes 1 gone free 143 1 0" "$VP_ENDED $([ "$VP_END_S" -le 15 ] && echo 1) $STEP_AT_EXIT $LOCKS_AFTER $RC $(grep -c 'STACK STATE UNKNOWN' <<<"$OUT") $(grep -c '(settled)' <<<"$OUT")"
done
# S14 stop stress: the step and the script are signalled almost at once (children-first). With bash's `wait` in
# on_stop, about a third of these stops left the script blocked for ever after the step had ended, with the locks held.
SN="${LCP_TEST_STOP_STRESS_N:-12}"
for how in manual ci; do
  hung=0; wrong=0
  for _ in $(seq 1 "$SN"); do
    reset; stop_run "$how" children-first 'sleep 3017' STUB_HANG_BUILD_SHA="$C2"
    if [ "$VP_ENDED" = no ]; then hung=$((hung + 1)); elif [ "$STEP_AT_EXIT $LOCKS_AFTER $RC" != "gone free 143" ]; then wrong=$((wrong + 1)); fi
  done
  tv "S14 [$how] $SN TERM stops during a hung build (children-first): none still running 20 s after the stop; each ended with the step gone, locks free, exit 143" \
     "0 0" "$hung $wrong"
done
reset; dep STUB_FAIL_CHECKOUT_SHA="$C2"
tv "S10 a 'set -e' exit (the script's own checkout fails) still ends with the final-state line (review RR-04)" "1 1" "$RC $(grep -c '^\[deploy\] final state' <<<"$OUT")"
reset; dep STUB_UNHEALTHY_ALL=1
tv "S11 the rollback ALSO fails: the final state does not say 'settled', it says the stack state is unknown (review RR-04)" "1 0 1" "$RC $(grep -c '(settled)' <<<"$OUT") $(grep -c 'STACK STATE UNKNOWN' <<<"$OUT")"
t  "S12 ROLLING_BACK=1 is set before the rollback's checkout of the previous commit (review RR-03)" bash -c 'b="$(awk "/^deploy_failed\(\) \{/{f=1} f; f && /^}/{exit}" "$1")"; r="$(grep -n "^  ROLLING_BACK=1" <<<"$b" | head -1 | cut -d: -f1)"; c="$(grep -n "attempting rollback" <<<"$b" | head -1 | cut -d: -f1)"; k="$(grep -n "checkout --quiet --detach \"\$PREV_GOOD\"" <<<"$b" | tail -1 | cut -d: -f1)"; [ -n "$r" ] && [ -n "$k" ] && [ -n "$c" ] && [ "$r" -lt "$k" ] && [ "$k" -lt "$c" ]' _ "$DEPLOY"
# RR-02: a stop in the instant before the step's pid is recorded — on_stop must still stop the step, and never the logger.
{ echo '#!/bin/bash'; echo 'set -euo pipefail'
  echo "APP_DIR='$T/app' STATE_DIR='$T/env' PREV_GOOD='$C1' SHA='$C2' STAGE=images ROLLING_BACK=0 STEP_PID='' FINAL_PRINTED=0 STACK_UNKNOWN=''"
  echo "HEALTH_URL='http://127.0.0.1:18080' DEPLOY_LOG='$T/h.log' STOP_WAIT_S=60   # the variables the extracted functions use"
  echo "exec > >(trap '' INT TERM HUP; exec tee -a '$T/h.log' /dev/null) 2>&1; TEE_PID=\$!"
  awk '/^(final_state|restore_head|stop_wait|on_stop)\(\) *\{/{f=1} f{print} f && /^}/{f=0}' "$DEPLOY"
  echo "trap 'on_stop TERM 143' TERM"
  echo "timeout 60 sleep 3016 &      # a running step whose pid was NOT recorded in STEP_PID"
  echo "echo ready > '$T/h.ready'; while :; do sleep 0.2; done"; } > "$T/harness.sh"
rm -f "$T/h.log" "$T/h.ready"; ( bash "$T/harness.sh" >/dev/null 2>&1; echo $? > "$T/h.rc" ) &
for _ in $(seq 1 50); do [ -e "$T/h.ready" ] && break; sleep 0.1; done
kill -TERM "$(pgrep -f "^bash $T/harness.sh")" 2>/dev/null; wait; sleep 0.3
tv "S13 a stop before STEP_PID is set still stops the step (child fallback); the logger survives and records the final state (review RR-02)" \
   "143 gone 1" "$(cat "$T/h.rc") $(pgrep -xf 'sleep 3016' >/dev/null && echo alive || echo gone) $(grep -c 'final state' "$T/h.log")"
pkill -xf 'sleep 3016' 2>/dev/null
reset; wf STUB_HANG_SCRIPT_FETCH=1 DEPLOY_TIMEOUT_FETCH=2s DEPLOY_TIMEOUT_KILL_AFTER=1s
tv "S5 a hung fetch in deploy-vps.sh is bounded (D-02): TIMED OUT, exit 1, the CI checkout undone" "1 1 $C1 $C1" "$RC $(grep -c 'fetch origin/develop TIMED OUT' <<<"$OUT") $(head_now) $(marker)"
t  "S5 no fetch left running" bash -c '! pgrep -xf "sleep 3018" >/dev/null'
reset; chmod 644 "$T/env/.env"; wf; chmod 600 "$T/env/.env"
tv "S6 a precondition failure after the CI checkout (env file 644): exit 1, HEAD restored to C1, the job says what the state is (D-04)" \
   "1 $C1 $C1 1 0" "$RC $(head_now) $(marker) $(grep -c "final state: HEAD=$C1 current-deploy.sha=$C1 (settled)" <<<"$OUT") $(grep -c 'back to the previous known-good commit' <<<"$OUT")"
t  "S7 the static shape of the CI command bounds its own fetch and execs the deploy (stop reaches it directly)" bash -c 'grep -q "timeout 5m git fetch --quiet origin develop" <<<"$1" && grep -q "exec bash docker/scripts/deploy-vps.sh" <<<"$1"' _ "$RUNBLOCK"
rm -f "$T/bin/git"

echo "== X. the contract's example 2 (outer 'light', deploy-vps.sh upgrades to build) — for comparison"
EX2="VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp light -- bash -c \"set -euo pipefail; cd '$T/app'; git fetch --quiet origin develop; git -c advice.detachedHead=false checkout --quiet --detach '$C2'; DEPLOY_PATH='$T/app' bash docker/scripts/deploy-vps.sh '$C2' develop\""
ex2() { OUT="$(env "$@" PATH="$T/bin:$PATH" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 bash -c "$EX2" 2>&1 </dev/null)"; RC=$?; }
reset; ex2
tv "X1 example 2 granted: deploys too" "0 $C2" "$RC $(marker)"
reset; hold 6 cs build; ex2 VPS_OP_DOUBLE_WAIT_CAP_S=1; unhold
tv "X2 example 2, build lock busy: 75 BUT the checkout already moved (HEAD ≠ current-deploy.sha → drift)" "75 $C2 $C1" "$RC $(head_now) $(marker)"
reset; ex2 VPS_OP_DOUBLE_NOW=04:30
tv "X3 example 2, protected period: 75 BUT HEAD moved (the 04:30 probe would report deployment-drift)" "75 $C2 $C1" "$RC $(head_now) $(marker)"
reset; ex2 VPS_OP_DOUBLE_MEMAVAIL_MB=1000 VPS_OP_DOUBLE_WAIT_CAP_S=2
tv "X4 example 2, admission refused: 75 BUT HEAD moved" "75 $C2 $C1" "$RC $(head_now) $(marker)"

echo "== R. rollback of the coordinator to v2 (models — the real v2 was not available)"
GUARD="$(sed -n '/^# --- vps-op guard v2 (isolation) ---$/,/^# --- end vps-op guard v2 ---$/p' "$DEPLOY")"
{ echo '#!/bin/bash'; printf '%s\n' "$GUARD"; echo 'echo "BODY-RAN"'; } > "$T/probe.sh"
probe() { OUT="$(cd "$T" && env "$@" bash probe.sh 2>&1 </dev/null)"; RC=$?; }
: > "$T/journal"; probe VPS_OP_DOUBLE_MODEL=v2-hint VPS_OP_DOUBLE_DEPTH_LIMIT=12
tv "R1 guard v2 on a v2 that trusts its own nesting hint: unbounded re-entry (the double stops it at depth 12)" "99 0" "$RC $(grep -c BODY-RAN <<<"$OUT")"
t  "R1 the journal shows repeated nested starts of the same script" bash -c '[ "$(grep -c "cmd=bash:probe.sh nested=hint-trusted" "$1")" -ge 10 ]' _ "$T/journal"
: > "$T/journal"; probe VPS_OP_DOUBLE_MODEL=v2-relock
tv "R2 guard v2 on a v2 that re-locks when nested: 75, the body never runs (not 'works as before')" "75 0" "$RC $(grep -c BODY-RAN <<<"$OUT")"
# The CI command's own breaker (outside the hashed block): `vps-op verify lcp build` before any change.
for m in v2-hint v2-relock; do
  reset; wf VPS_OP_DOUBLE_MODEL=$m VPS_OP_DOUBLE_DEPTH_LIMIT=12
  tv "R3 CI command on a $m coordinator: 64 before the checkout, no recursion" "64 $C1 0" "$RC $(head_now) $(grep -c 'DOUBLE-RECURSION-LIMIT' "$T/journal")"
done
# Proposed guard v2.1 (request to the isolation terminal): a re-entry marker inside the block.
sed -e 's#^elif { \[ -r "\$0" \] && \[ -x /usr/local/sbin/vps-op \]; }; then exec /usr/local/sbin/vps-op#elif [ -n "${VPS_OP_GUARD_REENTRY:-}" ]; then echo "vps-op guard: re-entered without a provable lock — refusing" >\&2; exit 64\nelif { [ -r "$0" ] \&\& [ -x /usr/local/sbin/vps-op ]; }; then VPS_OP_GUARD_REENTRY=1 exec /usr/local/sbin/vps-op#' "$T/probe.sh" > "$T/probe21.sh"
probe21() { OUT="$(cd "$T" && env "$@" bash probe21.sh 2>&1 </dev/null)"; RC=$?; }
probe21 VPS_OP_DOUBLE_MODEL=v2-hint VPS_OP_DOUBLE_DEPTH_LIMIT=12
tv "R4 proposed guard v2.1 on v2-hint: 64 after one level, no loop" "64 0" "$RC $(grep -c BODY-RAN <<<"$OUT")"
probe21
tv "R5 proposed guard v2.1 on v3: body runs once" "0 1" "$RC $(grep -c BODY-RAN <<<"$OUT")"
probe21 VPS_OP_GUARD_REENTRY=1
tv "R6 proposed guard v2.1, forged marker on v3: fails closed (64), never a bypass" "64 0" "$RC $(grep -c BODY-RAN <<<"$OUT")"

echo "== B. nightly backup vs deploy (backup-postgres.sh unchanged, unwrapped; crontab lines unchanged)"
bk() { OUT="$(env "$@" PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" BACKUP_DIR="$T/backups" KEEP=3 bash "$BACKUP" 2>&1 </dev/null)"; RC=$?; }
dumps() { find "$T/backups" -maxdepth 1 -name 'leadcapture-*' | wc -l | tr -d ' '; }
export VPS_OP_DOUBLE_BACKUP_LOCK="$T/backups/.backup.lock"
reset; rm -rf "$T/backups"; mkdir -p "$T/backups"
( env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" BACKUP_DIR="$T/backups" KEEP=3 STUB_DUMP_SLEEP=3 bash "$BACKUP" >"$T/b1.out" 2>&1; echo $? > "$T/b1.rc" ) &
sleep 0.8; s0=$(date +%s); dep VPS_OP_BUILD_WAIT=20; s1=$(date +%s); wait
tv "B1 a deploy started during the nightly backup waits (admission: LCP backup lock held), then deploys" "0 $C2 0 2" "$RC $(marker) $(cat "$T/b1.rc") $(dumps)"
t  "B1 the deploy waited for the backup (≥ 1 s)" test $((s1 - s0)) -ge 1
reset; rm -rf "$T/backups"; mkdir -p "$T/backups"
( cd "$T/app" && env PATH="$T/bin:$PATH" DEPLOY_PATH="$T/app" STATE_DIR="$T/env" HEALTH_TIMEOUT_S=5 STUB_BUILD_SLEEP=3 bash docker/scripts/deploy-vps.sh "$C2" develop >"$T/b2.out" 2>&1 </dev/null; echo $? > "$T/b2.rc" ) &
for _ in $(seq 1 80); do grep -q ' build ' "$STUB_CALLS" 2>/dev/null && break; sleep 0.1; done
bk; wait
tv "B2 the nightly backup started during a deploy is NOT skipped (published while the deploy holds lcp + build)" "0 2 0" "$RC $(dumps) $(cat "$T/b2.rc")"
reset; rm -rf "$T/backups"; mkdir -p "$T/backups"; hold 6 lcp build; bk; unhold
tv "B3 backup while any LCP build operation holds the locks: still runs (it takes no vps-op lock)" "0 2" "$RC $(dumps)"
t  "B4 backup-postgres.sh carries no guard and no vps-op call" bash -c '! grep -qE "vps-op|VPS_OP_" "$1"' _ "$BACKUP"

echo "== L. least privilege inside the build lock: every compose call of a deploy (incl. rollback) and a backup passes the allow-listed wrapper"
WRAPPER="$ROOT/ops/host/lcp-compose"
if [ -f "$WRAPPER" ]; then
  cat > "$T/config.json" <<JSON
{"name":"card-scanner-pro","services":{
 "api":{"image":"cardscanner/api:latest","build":{"context":"$T/app","dockerfile":"docker/Dockerfile.api"},"volumes":[{"type":"volume","source":"objectdata","target":"/data/objects"},{"type":"bind","source":"/opt/lead-capture-pro/env/gcs-service-account.json","target":"/secrets/gcs-service-account.json","read_only":true}]},
 "web":{"image":"cardscanner/web:latest","build":{"context":"$T/app","dockerfile":"docker/Dockerfile.web"},"ports":[{"host_ip":"127.0.0.1","published":"18080","target":80}]},
 "postgres":{"image":"postgres:16-alpine","volumes":[{"type":"volume","source":"pgdata","target":"/var/lib/postgresql/data"}]}}}
JSON
  printf '#!/bin/bash\n[ "$1" = -n ] && shift\necho "sudo $*" >> "$STUB_CALLS"\nexec bash "$@"\n' > "$T/bin/sudo"
  printf '#!/bin/bash\n[ "$1" = -Gn ] && { echo "leadpro"; exit 0; }\nexec /usr/bin/id "$@"\n' > "$T/bin/id"
  chmod 755 "$T/bin/sudo" "$T/bin/id"
  # the wrapper reads the compose model from root-owned pinned copies, byte-identical to the checkout's
  mkdir -p "$T/pin"; chmod 755 "$T/pin"; install -m 644 "$T/app/docker/docker-compose.yml" "$T/app/docker/compose.vps.yml" "$T/pin/"
  mkdir -p "$T/run"; chmod 700 "$T/run"
  WENV=(LCP_COMPOSE_WRAPPER="$WRAPPER" LCP_COMPOSE_APP_DIR="$T/app" LCP_COMPOSE_STATE_DIR="$T/env" LCP_COMPOSE_DOCKER="$T/bin/docker" LCP_COMPOSE_DEPLOY_USER="$(/usr/bin/id -un)" LCP_COMPOSE_PIN_DIR="$T/pin" LCP_COMPOSE_RUN_DIR="$T/run" STUB_CONFIG_JSON="$T/config.json")
  reset; dep "${WENV[@]}"
  tv "L1 coordinated deploy through sudo + wrapper: success, no direct docker compose call, nothing refused" "0 $C2 0 0" "$RC $(marker) $(grep -c '^docker compose -f docker-compose.yml' "$STUB_CALLS") $(grep -c REFUSED <<<"$OUT")"
  reset; dep "${WENV[@]}" BAD_SHA="$C2"
  tv "L2 unhealthy deploy + automatic rollback through the wrapper: exit 1, rolled back, nothing refused" "1 $C1 0" "$RC $(head_now) $(grep -c REFUSED <<<"$OUT")"
  reset; rm -rf "$T/backups"; mkdir -p "$T/backups"; bk "${WENV[@]}"
  tv "L3 nightly backup through the wrapper: published, nothing refused" "0 2 0" "$RC $(dumps) $(grep -c REFUSED <<<"$OUT")"
  rm -f "$T/bin/sudo" "$T/bin/id"
else
  echo "SKIP L: $WRAPPER not found"
fi

echo; echo "vps-op v3 integration tests (DOUBLE, not the real coordinator): $pass passed, $failn failed"
[ "$failn" = 0 ]
