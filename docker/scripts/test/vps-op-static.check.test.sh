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
fresh; mkdir -p "$T/kit"; printf '#!/bin/bash\nVPS_OP_MAX_PSI=99 /usr/local/sbin/vps-op lcp build -- make\n' > "$T/kit/steps.sh"
if check --kit "$T/kit"; then bad "M15 a kit script with a tuning variable: checker must fail"; else ok "M15 a kit script with a tuning variable: checker fails"; fi
echo; echo "vps-op static check mutation tests: $pass passed, $failn failed"; [ "$failn" = 0 ]
