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
case "$*" in
  *" config --format json") cat "$STUB_CONFIG_JSON";;
  *" config --services"*) printf 'api\npostgres\nweb\n';;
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
t  "G10 TERM: every lock released, no orphan deploy-vps.sh process" bash -c 'for f in "$1"/vps-*.lock; do flock -n -x "$f" true || exit 1; done; ! pgrep -f "bash docker/scripts/deploy-vps.sh $2" >/dev/null' _ "$T/lock" "$C2"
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
tv "G17 image user does not own /data/objects (uid change without migration): exit 1 before any compose up, marker kept" "1 0 $C1" "$RC $(grep -c ' up ' "$STUB_CALLS") $(marker)"
t  "G17 locks free afterwards" locks_free
reset; dep
tv "G16 no stdout/stderr line from the coordinator or the guard before the deploy banner" "[deploy] fetching origin/develop" "$(head -1 <<<"$OUT")"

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
tv "W8 unhealthy deploy: the job fails with the deploy's own status, rollback done" "1 $C1 1" "$RC $(head_now) $(grep -c 'attempted its automatic rollback' <<<"$OUT")"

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
  WENV=(LCP_COMPOSE_WRAPPER="$WRAPPER" LCP_COMPOSE_APP_DIR="$T/app" LCP_COMPOSE_STATE_DIR="$T/env" LCP_COMPOSE_DOCKER="$T/bin/docker" LCP_COMPOSE_DEPLOY_USER="$(/usr/bin/id -un)" STUB_CONFIG_JSON="$T/config.json")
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
