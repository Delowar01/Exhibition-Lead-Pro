#!/bin/bash
# Mutation tests for vps-op-static.check.sh: each mutation of a COPY of the relevant
# files must make the checker fail (and the unmodified copy must pass). Nothing of
# the repository is changed and no checked script is executed.
#   bash docker/scripts/test/vps-op-static.check.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/lcp-static-test.XXXXXX")"; trap 'rm -rf "$T"' EXIT
pass=0; failn=0
ok()  { pass=$((pass + 1)); echo "PASS $1"; }
bad() { failn=$((failn + 1)); echo "FAIL $1${2:+ — $2}"; }
fresh() {
  rm -rf "$T/r"; mkdir -p "$T/r/.github/workflows" "$T/r/docker/scripts/test"
  cp "$ROOT/.github/workflows/deploy-dev-vps.yml" "$T/r/.github/workflows/"
  cp "$ROOT"/docker/scripts/*.sh "$T/r/docker/scripts/"; cp "$HERE/vps-op-static.check.sh" "$T/r/docker/scripts/test/"
}
check() { bash "$T/r/docker/scripts/test/vps-op-static.check.sh" "$@" >"$T/out" 2>&1; }
fresh; if check; then ok "M0 unmodified copy passes"; else bad "M0 unmodified copy passes" "$(grep FAIL "$T/out" | head -2)"; fi
mut() {  # <label> <file relative to the copy> <sed expression>
  fresh; sed -i "$3" "$T/r/$2"
  if check; then bad "$1: checker must fail"; else ok "$1: checker fails ($(grep -oE 'FAIL S[0-9]+' "$T/out" | sort -u | tr '\n' ' '))"; fi
}
D=docker/scripts/deploy-vps.sh; W=.github/workflows/deploy-dev-vps.yml
mut "M1 a byte changed inside the guard block"         $D 's/exit 64; fi/exit 65; fi/'
mut "M2 project/kind changed to light"                  $D 's/^VPS_OP_PROJECT=lcp VPS_OP_KIND=build$/VPS_OP_PROJECT=lcp VPS_OP_KIND=light/'
mut "M2b kind read (unbounded re-entry even on v3)"      $D 's/^VPS_OP_PROJECT=lcp VPS_OP_KIND=build$/VPS_OP_PROJECT=lcp VPS_OP_KIND=read/'
mut "M2c line 3 turned into a heredoc (guard neutralised; hash, bash -n and first-command still pass)" $D "3s/.*/: <<'# --- end vps-op guard v2 ---'/"
mut "M2d trailing carriage return on line 3"            $D '3s/$/\r/'
mut "M2e trailing space on line 3"                      $D '3s/$/ /'
mut "M2f a second VPS_OP_PROJECT= line later in the file" $D 's/^set -euo pipefail$/set -euo pipefail\nVPS_OP_PROJECT=lcp VPS_OP_KIND=build/'
mut "M3 a command before the guard"                     $D '1a echo early'
mut "M4 set -euo pipefail moved before the guard"       $D '1a set -euo pipefail'
mut "M5 VPS_OP_BYPASS set in the workflow"              $W 's#VPS_OP_BUILD_WAIT=900 /usr/local#VPS_OP_BYPASS=1 VPS_OP_BUILD_WAIT=900 /usr/local#'
mut "M6 a tuning variable in the workflow"              $W 's#VPS_OP_BUILD_WAIT=900 /usr/local#VPS_OP_BLACKOUT=00:00-00:01 VPS_OP_BUILD_WAIT=900 /usr/local#'
mut "M7 another build wait value"                       $W 's#VPS_OP_BUILD_WAIT=900#VPS_OP_BUILD_WAIT=60#'
mut "M8 outer wrapper light instead of build"           $W 's#vps-op lcp build -- bash -c#vps-op lcp light -- bash -c#'
mut "M9 lock proof removed"                             $W 's#/usr/local/sbin/vps-op verify lcp build || #true || #'
mut "M10 another project coordinated"                   $W 's#/usr/local/sbin/vps-op lcp build#/usr/local/sbin/vps-op cs build#'
mut "M11 job timeout back to 30"                        $W 's/timeout-minutes: 55/timeout-minutes: 30/'
mut "M11b job timeout 45 (below the worst case)"          $W 's/timeout-minutes: 55/timeout-minutes: 45/'
mut "M11c ServerAliveCountMax removed"                    $W '/ServerAliveCountMax=6/d'
mut "M12 VPS_OP_BYPASS outside the block in deploy-vps.sh" $D 's/^set -euo pipefail$/set -euo pipefail\nexport VPS_OP_BYPASS=1/'
mut "M13 backup script takes a vps-op lock"             docker/scripts/backup-postgres.sh 's#^set -euo pipefail$#set -euo pipefail\n/usr/local/sbin/vps-op lcp light -- true#'
mut "M14 a syntax error in a product script"            docker/scripts/backup-check.sh 's/^set -euo pipefail$/set -euo pipefail; if then/'
# mutpy <label> <file relative to the copy> <python statement over s; a = extra args> [args…] — edits sed cannot express on one line
mutpy() {
  local label="$1" file="$2" code="$3"; shift 3; fresh
  python3 -I -c "import sys; p=sys.argv[1]; a=sys.argv[2:]; s=open(p).read(); s0=s; $code; assert s!=s0, 'mutation did not apply'; open(p,'w').write(s)" "$T/r/$file" "$@" \
    || { bad "$label: mutation did not apply"; return; }
  if check; then bad "$label: checker must fail"; else ok "$label: checker fails ($(grep -oE 'FAIL S[0-9]+' "$T/out" | sort -u | tr '\n' ' '))"; fi
}
OUTER='"VPS_OP_BUILD_WAIT=900 /usr/local/sbin/vps-op lcp build -- bash -c \"'
VERIFY="/usr/local/sbin/vps-op verify lcp build || { echo 'vps-op: the build lock of this command is not provable — nothing changed' >&2; exit 64; }; "
COMMENT_AT='          rc=0'
mutpy "M16 outer wrapper light, the build string kept in a comment (review R9)" $W \
  "s=s.replace(a[0], a[0].replace('lcp build','lcp light'), 1).replace(a[1]+chr(10), '          # '+a[0]+chr(10)+a[1]+chr(10), 1)" "$OUTER" "$COMMENT_AT"
mutpy "M17 in-command verify removed, kept in a comment (review R10)" $W \
  "s=s.replace(a[0], '', 1).replace(a[1]+chr(10), '          # '+a[0]+chr(10)+a[1]+chr(10), 1)" "$VERIFY" "$COMMENT_AT"
mutpy "M23 lock proof neutralised: 'verify lcp build || true' (review R13)" $W "s=s.replace(a[0], '/usr/local/sbin/vps-op verify lcp build || true; ', 1)" "$VERIFY"
mutpy "M24 an extra unbounded fetch after the bounded one (review R14)" $W \
  "s=s.replace('timeout 5m git fetch --quiet origin develop;', 'timeout 5m git fetch --quiet origin develop; git -c core.hooksPath=/tmp fetch --quiet origin develop;', 1)"
mutpy "M25 the deploy also run a second time, not exec'd (review R15)" $W \
  "s=s.replace('exec bash docker/scripts/deploy-vps.sh', 'exec bash docker/scripts/deploy-vps.sh '+chr(39)+'\$GITHUB_SHA'+chr(39)+' develop; true; bash docker/scripts/deploy-vps.sh', 1)"
mut "M26 on_stop waits for the step with bash's wait builtin again" $D 's/^    stop_wait "\$STEP_PID" /    wait "$STEP_PID" 2>\/dev\/null /'
mut "M26b stop_wait itself calls 'command wait'"           $D 's/^  local n=0 st$/  local n=0 st; command wait "$1" 2>\/dev\/null/'
mut "M26c the other-children loop waits with bash's wait"  $D 's/continue; stop_wait "\$kid"; done/continue; wait "$kid" 2>\/dev\/null; done/'
mut "M18 the CI fetch unbounded"                            $W 's#timeout 5m git fetch --quiet origin develop#git fetch --quiet origin develop#'
mut "M19 the deploy not exec'd (a stop would not reach it)"  $W 's#exec bash docker/scripts/deploy-vps.sh#bash docker/scripts/deploy-vps.sh#'
mut "M20 the deploy job's timeout removed (the verify job keeps its own)" $W '/^    timeout-minutes: 55$/d'
mut "M21 a second remote vps-op call in the step"           $W 's#^          rc=0$#          ssh vps "/usr/local/sbin/vps-op lcp light -- true" </dev/null || true\n          rc=0#'
mut "M22 the 255 message claims nothing about the outcome"  $W 's#its outcome is UNKNOWN here#see the log#'
fresh; mkdir -p "$T/kit"; printf '#!/bin/bash\nVPS_OP_MAX_PSI=99 /usr/local/sbin/vps-op lcp build -- make\n' > "$T/kit/steps.sh"
if check --kit "$T/kit"; then bad "M15 a kit script with a tuning variable: checker must fail"; else ok "M15 a kit script with a tuning variable: checker fails"; fi
echo; echo "vps-op static check mutation tests: $pass passed, $failn failed"; [ "$failn" = 0 ]
