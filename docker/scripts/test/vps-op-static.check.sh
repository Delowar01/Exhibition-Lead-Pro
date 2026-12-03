#!/bin/bash
# =============================================================================
# Static checks of the vps-op v3 integration (contract §14 "Static (CI)").
# NOTHING is executed: files are only parsed (bash -n), read and hashed.
# =============================================================================
#   bash docker/scripts/test/vps-op-static.check.sh [--kit <dir>]…
#
#   S1  bash -n of every product shell script under docker/scripts (not tests)
#   S2  deploy-vps.sh: line 1 is the shebang and the guard is the FIRST command
#       after it (nothing but the guard's own marker comment before it)
#   S3  the guard block appears exactly once; its identity hash (block without the
#       VPS_OP_PROJECT= line) is 0fcab6f9…; line 3 is BYTE-EXACTLY
#       `VPS_OP_PROJECT=lcp VPS_OP_KIND=build` and the only VPS_OP_PROJECT= line in the
#       file (the hash excludes that line — review F-21); `set -euo pipefail` comes after
#   S4  no VPS_OP_BYPASS anywhere in scope except inside that identity-hashed block
#   S5  no VPS_OP_* variable in workflows or kit scripts except VPS_OP_BUILD_WAIT=900;
#       in product scripts only the guard's own names, inside the block
#   S6  every vps-op call in workflows / kit scripts coordinates project lcp only
#   S7  the deploy workflow wraps the whole remote command in `vps-op lcp build`,
#       proves the lock (`vps-op verify lcp build`) before the checkout, bounds its fetch
#       (`timeout 5m`), execs the deploy, streams nothing (no `bash -s`), keeps the session
#       alive, maps 75/64/70, and its job timeout covers the waits (≥ 50 min). Checked on
#       the step's `run:` text with comment lines removed (review D-08), and the remote command
#       must equal a pinned template byte for byte (review RR-05); the timeout is read without a
#       YAML library (review D-09) and a missing value fails.
#   S8  backup-postgres.sh takes no vps-op lock (a fail-fast project lock could skip
#       the nightly backup while a deploy runs)
#   S9  deploy-vps.sh: on_stop waits for the stopped step through stop_wait (bounded poll of
#       /proc), and neither on_stop nor stop_wait calls bash's `wait` builtin (it was seen
#       to block for ever after the step had ended, with the coordinator's locks held)
# Scope: .github/workflows, docker (except docker/scripts/test), ops, scripts, and
# every --kit directory given (sealed kits are checked, never edited).
# =============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$ROOT/docker/scripts/deploy-vps.sh"; WF="$ROOT/.github/workflows/deploy-dev-vps.yml"
EXPECTED_BLOCK_SHA=0fcab6f9e16474a9896e0906acb45e98f4f168ff0b98a4206c742651a32b7347
BEGIN_MARK='# --- vps-op guard v2 (isolation) ---'; END_MARK='# --- end vps-op guard v2 ---'
KITS=()
while [ $# -gt 0 ]; do case "$1" in --kit) KITS+=("$2"); shift 2;; *) echo "usage: $0 [--kit <dir>]…"; exit 2;; esac; done
pass=0; failn=0
ok()  { pass=$((pass + 1)); echo "PASS $1"; }
bad() { failn=$((failn + 1)); echo "FAIL $1${2:+ — $2}"; }

# S1
n=0; for f in "$ROOT"/docker/scripts/*.sh; do bash -n "$f" 2>/dev/null || { bad "S1 bash -n ${f#$ROOT/}"; n=1; }; done
[ "$n" = 0 ] && ok "S1 bash -n: every product script under docker/scripts parses"

# S2 / S3
[ "$(sed -n 1p "$DEPLOY")" = '#!/bin/bash' ] && ok "S2 deploy-vps.sh line 1 is the shebang" || bad "S2 deploy-vps.sh line 1 is the shebang"
first_cmd="$(awk 'NR > 1 && $0 !~ /^[[:space:]]*(#|$)/ {print NR": "$0; exit}' "$DEPLOY")"
begin_line="$(grep -nxF -- "$BEGIN_MARK" "$DEPLOY" | head -1 | cut -d: -f1)"
[ "$begin_line" = 2 ] && [ "$first_cmd" = "3: VPS_OP_PROJECT=lcp VPS_OP_KIND=build" ] \
  && ok "S2 the guard is the first command after the shebang (marker line 2, VPS_OP_PROJECT=lcp VPS_OP_KIND=build line 3)" \
  || bad "S2 the guard is the first command after the shebang" "marker line '${begin_line:-none}', first command '$first_cmd'"
# F-21: the identity hash EXCLUDES the VPS_OP_PROJECT= line, so that line is pinned byte-exactly (no CR, no trailing
# space, kind build — light/read or a heredoc there would weaken or neutralise the guard) and must be the only one.
np="$(grep -c '^VPS_OP_PROJECT=' "$DEPLOY")"; l3="$(sed -n 3p "$DEPLOY")"
[ "$np" = 1 ] && [ "$l3" = 'VPS_OP_PROJECT=lcp VPS_OP_KIND=build' ] && [ "$(sed -n 3p "$DEPLOY" | od -An -c | tr -s ' ' | tr -d '\n')" = "$(printf 'VPS_OP_PROJECT=lcp VPS_OP_KIND=build\n' | od -An -c | tr -s ' ' | tr -d '\n')" ] \
  && ok "S3 line 3 is byte-exactly 'VPS_OP_PROJECT=lcp VPS_OP_KIND=build' and the only VPS_OP_PROJECT= line" \
  || bad "S3 the project/kind line" "VPS_OP_PROJECT= lines=$np, line 3='$l3'"
nb="$(grep -cxF -- "$BEGIN_MARK" "$DEPLOY")"; ne="$(grep -cxF -- "$END_MARK" "$DEPLOY")"
[ "$nb" = 1 ] && [ "$ne" = 1 ] && ok "S3 exactly one guard block" || bad "S3 exactly one guard block" "begin=$nb end=$ne"
sum="$(sed -n "/^$(printf '%s' "$BEGIN_MARK" | sed 's/[][\.*^$/]/\\&/g')\$/,/^$(printf '%s' "$END_MARK" | sed 's/[][\.*^$/]/\\&/g')\$/p" "$DEPLOY" | grep -v '^VPS_OP_PROJECT=' | sha256sum | cut -c1-64)"
[ "$sum" = "$EXPECTED_BLOCK_SHA" ] && ok "S3 guard block identity hash = ${EXPECTED_BLOCK_SHA:0:16}…" || bad "S3 guard block identity hash" "got $sum"
end_line="$(grep -nxF -- "$END_MARK" "$DEPLOY" | head -1 | cut -d: -f1)"
set_line="$(grep -nx 'set -euo pipefail' "$DEPLOY" | head -1 | cut -d: -f1)"
[ -n "$end_line" ] && [ -n "$set_line" ] && [ "$set_line" -gt "$end_line" ] && ok "S3 set -euo pipefail comes after the guard (line $set_line > $end_line)" || bad "S3 set -euo pipefail after the guard"

# Files in scope (product, workflows, host templates, kits); never the tests and never the double.
mapfile -t SCOPE < <( { find "$ROOT/.github/workflows" -type f 2>/dev/null; find "$ROOT/docker" -type f \( -name '*.sh' -o -name '*.yml' -o -name 'Dockerfile*' \) -not -path '*/docker/scripts/test/*' 2>/dev/null
                        find "$ROOT/ops" "$ROOT/scripts" -type f -not -path '*/node_modules/*' -not -path '*/test/*' 2>/dev/null; } | sort)
mapfile -t KITFILES < <(for k in "${KITS[@]}"; do find "$k" -type f \( -name '*.sh' -o -name '*.yml' -o -name '*.md' \) -not -path '*/test/*'; done | sort)
outside_block() { if [ "$1" = "$DEPLOY" ]; then sed "/^$(printf '%s' "$BEGIN_MARK" | sed 's/[][\.*^$/]/\\&/g')\$/,/^$(printf '%s' "$END_MARK" | sed 's/[][\.*^$/]/\\&/g')\$/d" "$1"; else cat "$1"; fi; }

# S4
hits=""; for f in "${SCOPE[@]}" "${KITFILES[@]}"; do [ "$(outside_block "$f" | grep -c 'VPS_OP_BYPASS')" != 0 ] && hits="$hits ${f#$ROOT/}"; done
[ -z "$hits" ] && ok "S4 no VPS_OP_BYPASS outside the identity-hashed guard block (${#SCOPE[@]} files + ${#KITFILES[@]} kit files)" || bad "S4 VPS_OP_BYPASS found" "$hits"

# S5
hits=""
for f in "${SCOPE[@]}" "${KITFILES[@]}"; do
  allow='^VPS_OP_BUILD_WAIT=900$'
  while IFS= read -r v; do [ -n "$v" ] || continue; [[ "$v" =~ $allow ]] || hits="$hits ${f#$ROOT/}:$v"; done < <(outside_block "$f" | grep -oE 'VPS_OP_[A-Z_]+(=[^ "'"'"';]*)?' | sort -u)
done
[ -z "$hits" ] && ok "S5 no VPS_OP_* variable outside the guard block except VPS_OP_BUILD_WAIT=900" || bad "S5 forbidden VPS_OP_* use" "$hits"

# S6
hits=""
for f in $(printf '%s\n' "${SCOPE[@]}" "${KITFILES[@]}" | grep -E '/\.github/workflows/|/kit|\.sh$'); do
  [ "$f" = "$DEPLOY" ] && continue
  while IFS= read -r c; do [[ "$c" =~ vps-op\ (verify\ )?lcp\ (read|light|build)( |$) ]] || hits="$hits ${f#$ROOT/}:[$c]"; done < <(outside_block "$f" | grep -oE '/usr/local/sbin/vps-op [a-z]+( [a-z]+)?( [a-z]+)?' )
done
[ -z "$hits" ] && ok "S6 every vps-op call coordinates project lcp only" || bad "S6 vps-op call for another project or kind" "$hits"

# S7 — on the deploy step's run: block, comment lines removed (a string kept in a comment proves nothing)
step="$(awk '/^      - name: Deploy exact commit over SSH/{f=1; next} f && /^      - name:/{exit} f && /^        run: \|/{r=1; next} f && r' "$WF" | grep -vE '^[[:space:]]*#')"
remote="$(grep -F '/usr/local/sbin/vps-op lcp ' <<<"$step")"
nremote="$(grep -c . <<<"$remote")"
pos() { grep -boF -- "$1" <<<"$remote" | head -1 | cut -d: -f1; }
v="$(pos '/usr/local/sbin/vps-op verify lcp build || ')"; f="$(pos 'timeout 5m git fetch --quiet origin develop;')"
c="$(pos 'git -c advice.detachedHead=false checkout --quiet --detach')"; x="$(pos "exec bash docker/scripts/deploy-vps.sh")"
remote_ok=1
[ "$nremote" = 1 ] || remote_ok=0
grep -qF '"VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- bash -c \"' <<<"$remote" || remote_ok=0
[ -n "$v" ] && [ -n "$f" ] && [ -n "$c" ] && [ -n "$x" ] && [ "$v" -lt "$f" ] && [ "$f" -lt "$c" ] && [ "$c" -lt "$x" ] || remote_ok=0
# RR-05: the one remote command, byte-for-byte (variables literal) — substrings in order could still hide
# `verify … || true`, a second unbounded fetch or a second, non-exec'd run of the deploy.
EXPECTED_REMOTE="$(cat <<'EXPECTED'
"VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- bash -c \"set -euo pipefail; /usr/local/sbin/vps-op verify lcp build || { echo 'vps-op: the build lock of this command is not provable — nothing changed' >&2; exit 64; }; cd '$VPS_DEPLOY_PATH'; timeout 5m git fetch --quiet origin develop; git -c advice.detachedHead=false checkout --quiet --detach '$GITHUB_SHA'; DEPLOY_PATH='$VPS_DEPLOY_PATH' exec bash docker/scripts/deploy-vps.sh '$GITHUB_SHA' develop\"" \
EXPECTED
)"
[ "$remote_ok" = 1 ] && ok "S7 deploy workflow (comments ignored): one remote command, whole of it under vps-op lcp build; verify, then the bounded fetch, the checkout and the exec'd deploy" \
  || bad "S7 deploy workflow remote command shape" "remote lines=$nremote verify@${v:-none} fetch@${f:-none} checkout@${c:-none} exec@${x:-none}"
[ "$(sed 's/^[[:space:]]*//' <<<"$remote")" = "$EXPECTED_REMOTE" ] && ok "S7 the remote command is byte-identical to the pinned template" \
  || bad "S7 the remote command differs from the pinned template" "update the template in this checker only together with a reviewed change of the command"
grep -qE '(^|[^-])bash -s' <<<"$step" && bad "S7 deploy workflow streams a script (bash -s)" || ok "S7 deploy workflow streams nothing (no bash -s)"
# timeout-minutes of the deploy job, read without a YAML library; missing or malformed → 0 → fail
to="$(awk '/^jobs:[[:space:]]*$/{j=1; next} j && /^  [A-Za-z0-9_-]+:[[:space:]]*$/{d=($0 ~ /^  deploy:/); next} j && /^[^ ]/{j=0} j && d && /^    timeout-minutes:[[:space:]]*[0-9]+[[:space:]]*(#.*)?$/{print $2; exit}' "$WF")"
[[ "$to" =~ ^[0-9]+$ ]] || to=0
[ "$to" -ge 50 ] && ok "S7 deploy job timeout $to min ≥ 50 (600 s host + 900 s build wait [+ 900 s admission] + deploy + rollback)" || bad "S7 deploy job timeout" "$to"
grep -q 'ServerAliveInterval=30' <<<"$step" && grep -q 'ServerAliveCountMax=6' <<<"$step" && ok "S7 deploy SSH keeps the session alive during silent waits (ServerAliveInterval/CountMax)" || bad "S7 ServerAlive options"
grep -qE '^ *64\) ' <<<"$step" && grep -qE '^ *70\) ' <<<"$step" && ok "S7 exit 64 and 70 map to explicit hard failures" || bad "S7 exit 64 / 70 mapping"
grep -qE '^ *75\) .*retry later' <<<"$step" && ok "S7 exit 75 maps to a 'retry later' failure" || bad "S7 exit 75 mapping"
grep -qE '^ *255\) .*UNKNOWN' <<<"$step" && ok "S7 exit 255 says the outcome is unknown and how to check it" || bad "S7 exit 255 message"

# S8
grep -qE 'vps-op|VPS_OP_' "$ROOT/docker/scripts/backup-postgres.sh" && bad "S8 backup-postgres.sh must not take a vps-op lock" || ok "S8 backup-postgres.sh takes no vps-op lock"

# S9 — function bodies read without executing anything; comment text ignored (a '#' at a word start)
fbody() { awk -v n="$1" '$0 ~ ("^" n "\\(\\) *\\{") {f=1} f {print} f && /^}/ {exit}' "$DEPLOY" | sed -E 's/(^|[[:space:]])#.*$//'; }
calls_wait() { grep -qE '(^|[;&|({!]|[[:space:]](then|do|else))[[:space:]]*((builtin|command|eval)[[:space:]]+)*wait([[:space:]]|;|$)' <<<"$1"; }
os="$(fbody on_stop)"; sw="$(fbody stop_wait)"
if [ -z "$os" ] || [ -z "$sw" ]; then bad "S9 on_stop / stop_wait not found in deploy-vps.sh"
elif ! grep -qE '^[[:space:]]*stop_wait "\$STEP_PID"' <<<"$os"; then bad "S9 on_stop does not wait for the step through stop_wait"
elif ! grep -q 'STOP_WAIT_S' <<<"$sw"; then bad "S9 stop_wait is not bounded by STOP_WAIT_S"
elif calls_wait "$os" || calls_wait "$sw"; then bad "S9 on_stop / stop_wait call bash's wait builtin" "$(calls_wait "$os" && echo on_stop) $(calls_wait "$sw" && echo stop_wait)"
else ok "S9 on_stop waits for the step through stop_wait (bounded /proc poll); neither calls bash's wait builtin"; fi

echo; echo "vps-op static checks: $pass passed, $failn failed (nothing executed)"
[ "$failn" = 0 ]
