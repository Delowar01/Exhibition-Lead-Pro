#!/bin/bash
# =============================================================================
# B30 RECOVERY RUNNER — LOCAL TEST SUITE (self-contained; NO docker daemon, NO network, NO host, NO secrets).
# Exercises the REAL runner library, the REAL host bootstrap, the REAL toolkit v1.2 backup script and the repository's
# REAL dump script (docker/scripts/backup-postgres.sh at the product commit) under a recording `docker` stub that keeps
# standard input attached on `compose exec` and prints psql command tags as the real tools do, against a
# synthetic encrypted-object volume (envelope headers only), a fake pg_dump stream, a throwaway backup tree and a
# detached worktree of the product commit as the "app directory", and the REAL registry / shared-id step of the workflow
# under a recording `gh` stub (GET only, synthetic registry JSON), and the REAL host-session step under an `ssh` stub.
# The real Docker client, `docker compose exec` and PostgreSQL are covered by b30-runner.integration.test.sh (opt-in,
# throwaway daemon only). Hosted dispatch is NOT verified by either.
# v1.4 (host coordinator vps-op v3): the bootstrap and the toolkit call /usr/local/sbin/vps-op, a fixed path. The suite
# re-runs itself in a private mount + PID namespace (unshare; as root, or through a user namespace) in which that path is
# a wrapper around the contract TEST DOUBLE stub/vps-op (written from the vps-op v3 integration contract by the vps-op
# integration workstream; NOT the real coordinator) and /run/lock is a private, empty lock directory. Nothing of it is
# visible outside the namespace; without unshare the suite refuses.
# Usage: bash .github/recovery/test/b30-runner.test.sh   (from any directory inside the repository checkout)
# =============================================================================
set -uo pipefail
if [ "${B30_T_IN_NS:-}" != 1 ]; then
  command -v unshare >/dev/null 2>&1 || { echo "REFUSED - unshare not found (the coordinator double needs a private mount namespace); nothing was done"; exit 3; }
  NSOPT=(--mount --pid --fork --mount-proc --propagation private); [ "$(id -u)" = 0 ] || NSOPT=(--user --map-root-user "${NSOPT[@]}")
  exec env B30_T_IN_NS=1 unshare "${NSOPT[@]}" bash "$0" "$@"
fi
ROOT="$(git rev-parse --show-toplevel)"; REC="$ROOT/.github/recovery"; KIT="$REC/toolkit"; STUB="$REC/test/stub"
# ---- pins of record (a re-pin to another release changes exactly these values) ----
PRODUCT_SHA="096d7506a66b5332336274f666159a723036e2f4"          # the deployed product
FP_PIN="fae275efc409c5020a792a7fb0d59689"                          # its schema fingerprint (0042 applied as the application role)
OPS_SHA="cb54afaf07ca0b0a20229da8de567f1a4611de35"                # the Stage 2B tooling of record (manifest record; v1.4)
RUNNER_REF="refs/heads/ops/b30-recovery-runner-096d7506"           # the branch this runner is served from
# ---- fixed history (never re-pinned) ----
V13="de0f2b816c094fd885909a6683eb68d2cb897374"                     # v1.3: the runner this line's v1.4 change is measured against
V13_PRODUCT="cd08c733ee0d1bd329eea59e96707fae42723b83"; V13_OPS="443fa16468e58eef1e4061cb02932b22eacc6698"
V13_FP="fae275efc409c5020a792a7fb0d59689"; V13_BRANCH="ops/b30-recovery-runner-cd08c733"
OLD_RUNNER_REF="refs/heads/ops/b30-recovery-runner"                # the 6a8dad1 runner (2b316ee) — never accepted here
A3FIX="3225ce217ca3d2871b24e900138a2db86fee3ee2"                   # the A3 restore correction this line is based on
T="$(mktemp -d)" && [ -n "$T" ] && [ -d "$T" ] || { echo "REFUSED - no temporary directory (is TMPDIR usable?); nothing was done"; exit 3; }   # every path below derives from T
chmod 700 "$T"
pass=0; fail=0
t()  { local n="$1"; shift; if "$@" >/dev/null 2>&1; then pass=$((pass+1)); echo "ok   - $n"; else fail=$((fail+1)); echo "FAIL - $n"; fi; }
tv() { local n="$1" want="$2" got="$3"; if [ "$want" = "$got" ]; then pass=$((pass+1)); echo "ok   - $n ($got)"; else fail=$((fail+1)); echo "FAIL - $n (want '$want' got '$got')"; fi; }
has() { grep -qx -- "$2" <<<"$1"; }
cleanup() { cd "$ROOT" 2>/dev/null; [ -d "$T/app" ] && git worktree remove --force "$T/app" >/dev/null 2>&1; rm -rf "$T"; }
trap cleanup EXIT
umask 077
# ---- v1.4: the host coordinator inside this private namespace (test double; see the header) ----
CO="$T/coordinator"; mkdir -p "$CO/sbin" "$CO/lock"; chmod 755 "$CO" "$CO/sbin" "$CO/lock"
cp "$STUB/vps-op" "$CO/sbin/vps-op-double"; chmod 755 "$CO/sbin/vps-op-double"
cat > "$CO/sbin/vps-op" <<'EOW'
#!/bin/bash
# TEST ONLY — never installed on a host. Inside the suite's private mount namespace this file is /usr/local/sbin/vps-op:
# it runs the contract test double (NOT the real coordinator) with the private lock directory bound at /run/lock, a
# simulated deploy identity (leadpro) for unprivileged users, a journal and short waits. Controls: lines
# VPS_OP_DOUBLE_<NAME>=<value> in /run/lock/vps-op-test.controls.
[ "$(id -u)" = 0 ] || export VPS_OP_DOUBLE_USER=leadpro
export VPS_OP_LOCKDIR=/run/lock VPS_OP_DOUBLE_JOURNAL=/run/lock/vps-op-test.journal VPS_OP_DOUBLE_WAIT_CAP_S=2 VPS_OP_DOUBLE_POLL_S=1
if [ -r /run/lock/vps-op-test.controls ]; then
  while IFS='=' read -r k v; do case "$k" in VPS_OP_DOUBLE_[A-Z_]*) export "$k=$v";; esac; done < /run/lock/vps-op-test.controls
fi
exec /usr/local/sbin/vps-op-double "$@"
EOW
chmod 755 "$CO/sbin/vps-op"
for l in host build lcp web cs erp po marcom; do : > "$CO/lock/vps-$l.lock"; chmod 644 "$CO/lock/vps-$l.lock"; done
: > "$CO/lock/vps-op-test.journal"; chmod 666 "$CO/lock/vps-op-test.journal"
mount --bind "$CO/sbin" /usr/local/sbin && mount --bind "$CO/lock" /run/lock \
  || { echo "REFUSED - the coordinator double could not be bound inside the private namespace; nothing was done"; exit 3; }
ctl() { printf '%s\n' "$@" > /run/lock/vps-op-test.controls; }      # test controls for the double (empty: none)
journal() { cat /run/lock/vps-op-test.journal; }
: > /run/lock/vps-op-test.controls

echo "== A. statics"
for f in "$REC/b30-runner-lib.sh" "$REC/b30-host-bootstrap.sh" "$KIT/b30-backup-set.sh" "$KIT/b30-restore-rehearsal.sh" "$KIT/b30-keyid-owner.sh" "$STUB/docker" "$STUB/vps-op" "$0"; do t "bash -n $(basename "$f")" bash -n "$f"; done
W="$ROOT/.github/workflows/b25-stage1-inspection.yml"   # the REGISTERED path (workflow id 376505024), served by this branch
WOLD="$ROOT/.github/workflows/b30-recovery-runner.yml"   # the first, unregistered path — must be absent
REGP=".github/workflows/b25-stage1-inspection.yml"; OLDP=".github/workflows/b30-recovery-runner.yml"
t "workflow file present" test -f "$W"
if python3 -c 'import yaml' 2>/dev/null; then
  t "workflow YAML parses with 8 steps" python3 -c "import yaml,sys; d=yaml.safe_load(open('$W')); j=d['jobs']['recovery']; assert len(j['steps'])==8; assert j['if']==\"github.ref == '$RUNNER_REF' && github.event_name == 'workflow_dispatch'\"; on=d.get('on', d.get(True)); assert list(on['workflow_dispatch']['inputs'])==['mode','confirm_product_sha','confirm_recovery','confirm_quiet_period','confirm_paused','quiet_start','quiet_end']; assert d['concurrency']=={'group':'deploy-dev-vps','cancel-in-progress':False}; assert d['permissions']=={'contents':'read','actions':'read'}; assert on['workflow_dispatch']['inputs']['mode']['options']==['b30_recovery_check','b30_recovery_set']; n=[x.get('name','') for x in j['steps']]; assert n[1].startswith('Guard') and n[2].startswith('Validate inputs') and n[3].startswith('Validate secrets') and n[4].startswith('No other coordination run') and n[5].startswith('Install SSH key') and n[6].startswith('Recovery runner') and n[7].startswith('Remove runner-side files'), n"
else echo "note - PyYAML unavailable: YAML structure check skipped"; fi
pin() { grep -E "^  $1: " "$W" | awk '{print $2}'; }
tv "workflow pin = lib sha256" "$(sha256sum "$REC/b30-runner-lib.sh" | cut -c1-64)" "$(pin B30_LIB_SHA256)"
tv "workflow pin = bootstrap sha256" "$(sha256sum "$REC/b30-host-bootstrap.sh" | cut -c1-64)" "$(pin B30_BOOTSTRAP_SHA256)"
tv "workflow pin = toolkit SHA256SUMS sha256" "$(sha256sum "$KIT/SHA256SUMS" | cut -c1-64)" "$(pin B30_SUMS_SHA256)"
tv "workflow product pin" "$PRODUCT_SHA" "$(pin B30_PRODUCT_SHA)"
tv "workflow expected ref = this runner's own branch" "$RUNNER_REF" "$(pin B30_EXPECTED_REF)"
t "the old runner ref is accepted nowhere in the workflow (only named in the comment that says so)" bash -c "! grep -vE '^\s*#' '$W' | grep -qE 'refs/heads/ops/b30-recovery-runner([^-]|\$)'"
t "the confirm_product_sha description names the product pin" bash -c "grep -q 'type the locked product commit ($PRODUCT_SHA)' '$W'"
tv "registered workflow id constant" "376505024" "$(pin B30_REGISTERED_WORKFLOW_ID | tr -d '"')"
tv "workflow path constant = the registered path" "$REGP" "$(pin B30_WORKFLOW_PATH)"
t "old (unregistered) workflow path absent from the tree and the index" bash -c "! test -e '$WOLD' && cd '$ROOT' && [ -z \"\$(git ls-files '$OLDP')\" ]"
tv "ALLOWED_FILES lists the registered path and not the old one" "1 0" "$(grep -c '^\.github/workflows/b25-stage1-inspection\.yml$' "$REC/ALLOWED_FILES") $(grep -c 'b30-recovery-runner\.yml' "$REC/ALLOWED_FILES")"
t "scope guard regex names the registered path only" bash -c "grep -qF 'workflows/b25-stage1-inspection\\.yml' '$REC/b30-runner-lib.sh' && ! grep -q 'b30-recovery-runner' '$REC/b30-runner-lib.sh'"
t "no Stage 2B / migration / deployment mode or command reachable from the runner files" bash -c "! grep -qE 'stage2b_|migrate-storage|--copy|--verify|postverify|deploy-vps|compose up|compose down|drizzle' '$W' '$REC/b30-host-bootstrap.sh' '$REC/b30-runner-lib.sh'"
t "workflow never dispatches: GET-only API use, no POST / dispatches / gh workflow run, actions permission read" bash -c "! grep -qE 'method POST|/dispatches|gh workflow run|gh run (rerun|cancel)|actions: write|contents: write' '$W' && grep -q 'gh api --method GET' '$W' && grep -q '^  actions: read$' '$W'"
t "shared id 376505024 is SELF, never an allow-list entry (no duplicate)" bash -c "! grep -qE '^\s*\"376505024=' '$W' && grep -q 'SELF_ID=\"\$B30_REGISTERED_WORKFLOW_ID\"' '$W' && grep -q 'duplicate self entry' '$W'"
t "backup-health-alert is in the blocking (busy) loop" bash -c "grep -qF 'for e in \"\${ALLOW[@]}\" \"\${KNOWN_OTHER[@]}\" \"\$SELF_ID=\$SELF_PATH\"' '$W'"
t "no claim that pushing registers a dispatch-only workflow; check mode = product-data read-only; confirmations = attestation, not technical upload prevention (step order: guard, inputs, secrets, registry, SSH, host, cleanup asserted in the YAML check)" bash -c "! grep -qi 'Registered by pushing' '$W' '$REC/README.md' && grep -q 'PRODUCT-DATA READ-ONLY' '$W' && grep -q 'PRODUCT-DATA READ-ONLY' '$REC/README.md' && grep -qi 'NOT a technical upload' '$W' && grep -qi 'not.* a technical upload prevention' '$REC/README.md'"
t "bootstrap runs only the toolkit backup script (CHECK_ONLY + set), never the restore or key-id script" bash -c "[ \"\$(grep -cE 'bash \./b30-backup-set\.sh' '$REC/b30-host-bootstrap.sh')\" = 2 ] && ! grep -qE 'bash \./b30-(restore|keyid)' '$REC/b30-host-bootstrap.sh'"
t "toolkit SHA256SUMS verifies" bash -c "cd '$KIT' && LC_ALL=C sha256sum -c --quiet --strict SHA256SUMS"
tv "toolkit = 5 listed files + SHA256SUMS" "6" "$(ls -1 "$KIT" | wc -l | tr -d ' ')"
tv "no \${{ inputs }} inside run blocks (inputs reach shells via env only)" "0" "$(awk '/^        run: \|/{r=1;next} /^      - name:/{r=0} r && /\$\{\{ *inputs\./' "$W" | wc -l | tr -d ' ')"
tv "no \${{ secrets }} inside run blocks" "0" "$(awk '/^        run: \|/{r=1;next} /^      - name:/{r=0} r && /\$\{\{ *secrets\./' "$W" | wc -l | tr -d ' ')"
t "strict host key checking, no ssh-keyscan command" bash -c "grep -q 'StrictHostKeyChecking yes' '$W' && ! grep -qE '^\s*ssh-keyscan' '$W'"
t "ssh command is one of two constants (v1.5: the coordinator's read / light), stream built from %q assignments" bash -c "grep -q 'ssh vps \"\$remote\" <' '$W' && grep -q \"printf 'MODE=%q\" '$W' && grep -q \"printf 'B30_PAYLOAD_B64=%q\" '$W'"
echo "-- A v1.4/v1.5: the host coordinator (vps-op v3); a set is an LCP light operation"
WF_READ="$(sed -n "s/^          remote='\(.*\)'\$/\1/p" "$W")"
WF_SET="$(sed -n "s/^          \[ \"\$MODE\" = b30_recovery_check \] || remote='\(.*\)'\$/\1/p" "$W")"
tv "A v1.4 workflow: check mode runs under the coordinator's read kind" "/usr/local/sbin/vps-op lcp read -- bash -s" "$WF_READ"
tv "A v1.5 workflow: set mode runs as an LCP light operation (no build lock, no admission, no coordinator variable)" "/usr/local/sbin/vps-op lcp light -- bash -s" "$WF_SET"
tv "A v1.5 no coordinator variable in the code lines of the workflow, the library, the bootstrap and the toolkit scripts" "" "$(cat "$W" "$REC"/*.sh "$KIT"/*.sh | grep -v '^[[:space:]]*#' | grep -oE 'VPS_OP_[A-Z_]+' | LC_ALL=C sort -u | paste -sd' ' -)"
tv "A v1.4/v1.5 the only coordinator variable named anywhere (comments: the v1.4 history) is VPS_OP_BUILD_WAIT=900" "VPS_OP_BUILD_WAIT=900" "$(grep -ohE 'VPS_OP_[A-Z_]+(=[0-9]+)?' "$W" "$REC"/*.sh "$KIT"/*.sh | LC_ALL=C sort -u | paste -sd' ' -)"
tv "A v1.5 no bypass, no emergency use, no build kind, no other coordinator command in code lines" 0 "$(cat "$W" "$REC"/*.sh "$KIT"/*.sh | grep -v '^[[:space:]]*#' | grep -ciE 'bypass|vps-op"? +(emergency|status|host|(lcp|host) +(build|host))( |$)|verify lcp build')"
tv "A v1.4 the coordinator path is a fixed constant: bootstrap 1, set script 1, restore 1" "1 1 1" "$(grep -cxF 'VPS_OP="/usr/local/sbin/vps-op"   # v1.4: the host coordinator; a fixed path (a streamed variable of this name is replaced)' "$REC/b30-host-bootstrap.sh") $(grep -c '^readonly B30_VPS_OP="/usr/local/sbin/vps-op"' "$KIT/b30-backup-set.sh") $(grep -c '^readonly B30_VPS_OP="/usr/local/sbin/vps-op"' "$KIT/b30-restore-rehearsal.sh")"
tv "A v1.5 proof of an LCP operation (verify lcp light) asked once in each: bootstrap (set mode), set script, restore (real run)" "1 1 1" "$(grep -c '"\$VPS_OP" verify lcp light' "$REC/b30-host-bootstrap.sh") $(grep -c '"\$B30_VPS_OP" verify lcp light' "$KIT/b30-backup-set.sh") $(grep -c '"\$B30_VPS_OP" verify lcp light' "$KIT/b30-restore-rehearsal.sh")"
WAITS_MIN=10   # v1.5 (light): the contract's worst case before a set starts is the host lock, 600 s (v1.4, build: 40 min)
tv "A v1.5 the approved window leaves room for the coordinator's waits and the set: minimum left at dispatch ≥ waits + 10 min (v1.4's 50 kept)" "50 1" "$(sed -n 's/^B30_MIN_REMAINING_MIN=\([0-9]*\) .*/\1/p' "$REC/b30-runner-lib.sh") $([ "$(sed -n 's/^B30_MIN_REMAINING_MIN=\([0-9]*\) .*/\1/p' "$REC/b30-runner-lib.sh")" -ge $((WAITS_MIN + 10)) ] && echo 1 || echo 0)"
tv "A v1.5 the job limit covers the waits, the set and the steps before it (≥ waits + 15 min; v1.4's 55 kept)" "55 1" "$(sed -n 's/^    timeout-minutes: \([0-9]*\)$/\1/p' "$W") $([ "$(sed -n 's/^    timeout-minutes: \([0-9]*\)$/\1/p' "$W")" -ge $((WAITS_MIN + 15)) ] && echo 1 || echo 0)"
tv "A v1.5 the 75 message names the causes of a light operation, not the build lock or admission" "1 0" "$(grep -c 'exit 75: another LCP operation, host maintenance or less than 2 GB free disk' "$W") $(grep -v '^[[:space:]]*#' "$W" | grep -ciE '75.*(build lock|admission|protected period)')"
tv "A v1.4 the workflow reports the coordinator's 75 / 64 / 70 as such" "1 1 1" "$(grep -c '75) echo "::error::host coordinator busy' "$W") $(grep -c '64) echo "::error::host coordinator refused' "$W") $(grep -c '70) echo "::error::host coordinator lock files are missing' "$W")"
t "host stdout captured to a file and filtered; stderr discarded" bash -c "grep -q 'b30-summary.raw\" 2>/dev/null' '$W' && grep -q 'b30_filter_summary <' '$W'"
t "runner removes its files always" bash -c "grep -q 'if: always()' '$W' && grep -q 'b30-stream.sh' '$W'"
tv "bootstrap invokes the set run exactly once (no loop, no retry)" "1" "$(grep -cE '&& B30_SCRIPT_DIR="\$KIT" KEEP=1000 B30_EXPECTED_UNREGISTERED="\$EXP_UNREG" bash \./b30-backup-set\.sh \)' "$REC/b30-host-bootstrap.sh")"
tv "bootstrap: the expected-unregistered value is set in exactly two places, to 4 / 0 by the phase (set mode) and to 4 (check mode)" "1 1 2" "$(grep -cxF '  case "${B30_SET_PHASE:-}" in pre-copy) EXP_UNREG=4;; post-copy) EXP_UNREG=0;; *) finish REFUSED_bad_set_phase;; esac' "$REC/b30-host-bootstrap.sh") $(grep -cxF '  B30_SET_PHASE=pre-copy; EXP_UNREG=4' "$REC/b30-host-bootstrap.sh") $(grep -cE 'EXP_UNREG=[0-9]' "$REC/b30-host-bootstrap.sh")"
tv "bootstrap invokes CHECK_ONLY exactly once" "1" "$(grep -c 'B30_CHECK_ONLY=1 B30_SCRIPT_DIR' "$REC/b30-host-bootstrap.sh")"
t "bootstrap never prints raw log lines (only out of fixed tokens)" bash -c "! grep -qE 'cat \"\\\$RAW\"|tail .*\"\\\$RAW\"' '$REC/b30-host-bootstrap.sh'"
t "toolkit files + lib + bootstrap are 0644 in git terms (no executable bit required; invoked with bash)" bash -c "cd '$ROOT' && [ -z \"\$(find .github/recovery -type f -name '*.sh' -perm /111 ! -path '*/test/stub/*')\" ]"
for f in $(grep -v '^#' "$REC/ALLOWED_FILES" | grep .); do t "allowed file exists: $f" test -f "$ROOT/$f"; done
t "production backup script untouched vs the product commit" bash -c "cd '$ROOT' && git diff --quiet $PRODUCT_SHA HEAD -- docker/scripts/backup-postgres.sh && [ -z \"\$(git status --porcelain -- docker/scripts/backup-postgres.sh)\" ]"
IDPAT="$(printf 'BEGIN (RSA|OPENSSH) PRIVATE|cl%saude|an%sthropic|session_01[0-9A-Za-z]{6,}' '' '')"
t "no secret / identifier strings in the recovery files" bash -c "! grep -rniE '$IDPAT' '$REC' '$W'"
t "toolkit v1.1 prechecks present (stale tmp, orphan sidecar, retention candidate, incomplete set)" bash -c "grep -q 'stale temporary dump' '$KIT/b30-backup-set.sh' && grep -q 'orphan sidecar' '$KIT/b30-backup-set.sh' && grep -q 'retention-pruning candidate' '$KIT/b30-backup-set.sh' && grep -q 'INCOMPLETE recovery set' '$KIT/b30-backup-set.sh'"

echo "== B. runner library — input validation and windows"
# shellcheck source=/dev/null
. "$REC/b30-runner-lib.sh"
export -f b30_filter_summary b30_refuse
NOW=$(( $(date -u -d '2026-11-02 12:30:00 UTC' +%s) ))   # fixed clock for the window tests (12:30 UTC)
vi() { # <mode> <sha> <rec> <quiet> <paused> <start> <end> → prints result token
  local o; o="$(MODE="$1" IN_PRODUCT_SHA="$2" IN_RECOVERY="$3" IN_QUIET="$4" IN_PAUSED="$5" IN_START="$6" IN_END="$7" B30_PRODUCT_SHA="$PRODUCT_SHA" NOW_EPOCH="$NOW" b30_validate_inputs 2>&1)"; local rc=$?
  if [ "$rc" = 0 ]; then echo "ok"; else printf '%s' "$o" | grep -oE 'b30_input_error=[a-z_]+' | cut -d= -f2; fi; }
OK_S="2026-11-02T12:00Z"; OK_E="2026-11-02T13:30Z"
tv "check mode, all empty" ok "$(vi b30_recovery_check '' '' '' '' '' '')"
tv "check mode refuses a confirmation" must_be_empty_in_check_mode "$(vi b30_recovery_check "$PRODUCT_SHA" '' '' '' '' '')"
tv "check mode refuses a window" must_be_empty_in_check_mode "$(vi b30_recovery_check '' '' '' '' "$OK_S" "$OK_E")"
tv "set mode positive" ok "$(vi b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode missing product sha" confirmation_mismatch_product_sha "$(vi b30_recovery_set '' "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode wrong product sha" confirmation_mismatch_product_sha "$(vi b30_recovery_set "${PRODUCT_SHA:0:39}$([ "${PRODUCT_SHA: -1}" = 0 ] && echo 1 || echo 0)" "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode refuses the old product pin 6a8dad1" confirmation_mismatch_product_sha "$(vi b30_recovery_set 6a8dad1fe161dc1b31041794e5e3532e9f13327c "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode wrong recovery string" confirmation_mismatch_recovery "$(vi b30_recovery_set "$PRODUCT_SHA" "CREATE_B30_RECOVERY_SET" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode missing quiet-period confirmation" confirmation_mismatch_quiet_period "$(vi b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY" "" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode missing paused assertion" confirmation_mismatch_paused "$(vi b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "paused" "$OK_S" "$OK_E")"
tv "set mode extra text in a confirmation" confirmation_mismatch_recovery "$(vi b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY " "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "unknown mode" unknown_mode "$(vi b30_recovery_copy "$PRODUCT_SHA" "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
# v1.3: the recovery confirmation selects the phase — two exact strings, nothing else
vp() { MODE="$1" IN_PRODUCT_SHA="$2" IN_RECOVERY="$3" IN_QUIET="$4" IN_PAUSED="$5" IN_START="$6" IN_END="$7" B30_PRODUCT_SHA="$PRODUCT_SHA" NOW_EPOCH="$NOW" b30_validate_inputs 2>&1 | grep -oE 'b30_set_phase=[a-z-]+|b30_input_error=[a-z_]+' | head -1; }
tv "the post-copy confirmation string is the fixed constant" "CREATE_B30_POST_COPY_RECOVERY_SET" "$B30_REQ_RECOVERY_POST"
tv "set mode, pre-copy confirmation → phase pre-copy" "b30_set_phase=pre-copy" "$(vp b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode, post-copy confirmation → phase post-copy" "b30_set_phase=post-copy" "$(vp b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY_POST" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode, post-copy confirmation with a trailing space refused" confirmation_mismatch_recovery "$(vi b30_recovery_set "$PRODUCT_SHA" "$B30_REQ_RECOVERY_POST " "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode, lower-case post-copy confirmation refused" confirmation_mismatch_recovery "$(vi b30_recovery_set "$PRODUCT_SHA" "create_b30_post_copy_recovery_set" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode, a phase word instead of the confirmation refused" confirmation_mismatch_recovery "$(vi b30_recovery_set "$PRODUCT_SHA" "post-copy" "$B30_REQ_QUIET" "$B30_REQ_PAUSED" "$OK_S" "$OK_E")"
tv "set mode, post-copy still needs the window rules" window_overlaps_exclusion "$(MODE=b30_recovery_set IN_PRODUCT_SHA="$PRODUCT_SHA" IN_RECOVERY="$B30_REQ_RECOVERY_POST" IN_QUIET="$B30_REQ_QUIET" IN_PAUSED="$B30_REQ_PAUSED" IN_START=2026-11-02T10:30Z IN_END=2026-11-02T11:30Z B30_PRODUCT_SHA="$PRODUCT_SHA" NOW_EPOCH="$(date -u -d '2026-11-02 10:40:00 UTC' +%s)" b30_validate_inputs 2>&1 | grep -oE 'b30_input_error=[a-z_]+' | cut -d= -f2)"
tv "check mode refuses the post-copy confirmation" must_be_empty_in_check_mode "$(vi b30_recovery_check '' "$B30_REQ_RECOVERY_POST" '' '' '' '')"
tv "check mode output unchanged (no phase field)" "b30_inputs=ok b30_mode=b30_recovery_check" "$(MODE=b30_recovery_check IN_PRODUCT_SHA='' IN_RECOVERY='' IN_QUIET='' IN_PAUSED='' IN_START='' IN_END='' B30_PRODUCT_SHA="$PRODUCT_SHA" b30_validate_inputs 2>&1)"
tv "b30_set_phase_of: pre / post / empty / other" "pre-copy post-copy 1 1" "$(b30_set_phase_of "$B30_REQ_RECOVERY") $(b30_set_phase_of "$B30_REQ_RECOVERY_POST") $(b30_set_phase_of '' >/dev/null; echo $?) $(b30_set_phase_of 'CREATE_B30_RECOVERY_SET' >/dev/null; echo $?)"
wc_() { local o; o="$(b30_window_check "$1" "$2" "$3" 2>&1)"; local rc=$?; if [ "$rc" = 0 ]; then echo ok; else printf '%s' "$o" | grep -oE 'b30_input_error=[a-z_]+' | cut -d= -f2; fi; }
tv "window malformed (no Z)" timestamp_malformed "$(wc_ 2026-11-02T12:00 "$OK_E" "$NOW")"
tv "window malformed (seconds)" timestamp_malformed "$(wc_ 2026-11-02T12:00:00Z "$OK_E" "$NOW")"
tv "window invalid date" timestamp_invalid "$(wc_ 2026-13-40T12:00Z "$OK_E" "$NOW")"
tv "window spans days" window_spans_days "$(wc_ 2026-11-02T23:30Z 2026-11-03T00:30Z "$(date -u -d '2026-11-02 23:45:00 UTC' +%s)")"
tv "window order" window_order "$(wc_ "$OK_E" "$OK_S" "$NOW")"
tv "window too long" window_too_long "$(wc_ 2026-11-02T12:00Z 2026-11-02T16:30Z "$NOW")"
tv "window not started" window_not_started "$(wc_ 2026-11-02T13:00Z 2026-11-02T14:00Z "$NOW")"
tv "window expired" window_expired "$(wc_ 2026-11-02T11:00Z 2026-11-02T12:00Z "$NOW")"
tv "window remaining too short" window_remaining_too_short "$(wc_ 2026-11-02T12:00Z 2026-11-02T12:35Z "$NOW")"
tv "v1.4: 49 minutes left is too short; 50 minutes left is enough (room for the coordinator's waits)" "window_remaining_too_short ok" "$(wc_ 2026-11-02T12:00Z 2026-11-02T13:19Z "$NOW") $(wc_ 2026-11-02T12:00Z 2026-11-02T13:20Z "$NOW")"
tv "window overlaps nightly backup exclusion" window_overlaps_exclusion "$(wc_ 2026-11-02T02:30Z 2026-11-02T03:30Z "$(date -u -d '2026-11-02 02:40:00 UTC' +%s)")"
tv "window overlaps backup-health exclusion" window_overlaps_exclusion "$(wc_ 2026-11-02T10:30Z 2026-11-02T11:30Z "$(date -u -d '2026-11-02 10:40:00 UTC' +%s)")"
tv "window just after the health exclusion" ok "$(wc_ 2026-11-02T10:45Z 2026-11-02T11:45Z "$(date -u -d '2026-11-02 10:50:00 UTC' +%s)")"
tv "window written as ending at 00:00Z of the same day is refused (same-day rule; use 23:59Z)" window_order "$(wc_ 2026-11-02T22:30Z 2026-11-02T00:00Z "$(date -u -d '2026-11-02 23:00:00 UTC' +%s)")"

echo "== C. runner library — identity, scope, pins, filter"
export GH_REPOSITORY="owner/repo"
gi() { GH_REF="$1" GH_SHA="$2" GH_WORKFLOW_REF="$3" EXPECTED_REF="$RUNNER_REF" EXPECTED_WORKFLOW_PATH="$REGP" b30_guard_identity 2>&1 | grep -oE '(b30_identity=ok|b30_input_error=[a-z_]+)' | head -1; }
HEADSHA="$(git -C "$ROOT" rev-parse HEAD)"
tv "identity ok (registered path on this branch at HEAD)" "b30_identity=ok" "$(cd "$ROOT" && gi "$RUNNER_REF" "$HEADSHA" "owner/repo/$REGP@$RUNNER_REF")"
tv "identity refuses the OLD unregistered path" "b30_input_error=workflow_ref_mismatch" "$(cd "$ROOT" && gi "$RUNNER_REF" "$HEADSHA" "owner/repo/$OLDP@$RUNNER_REF")"
tv "identity refuses the 6a8dad1 runner's branch (ops/b30-recovery-runner)" "b30_input_error=wrong_branch" "$(cd "$ROOT" && gi "$OLD_RUNNER_REF" "$HEADSHA" "owner/repo/$REGP@$OLD_RUNNER_REF")"
tv "identity refuses a workflow_ref at the 6a8dad1 runner's branch" "b30_input_error=workflow_ref_mismatch" "$(cd "$ROOT" && gi "$RUNNER_REF" "$HEADSHA" "owner/repo/$REGP@$OLD_RUNNER_REF")"
tv "identity refuses the registered path on the Stage 2B branch ref" "b30_input_error=wrong_branch" "$(cd "$ROOT" && gi refs/heads/ops/b25-stage2b-migration-tooling "$HEADSHA" "owner/repo/$REGP@refs/heads/ops/b25-stage2b-migration-tooling")"
tv "identity refuses a workflow_ref that names the registered path at another ref" "b30_input_error=workflow_ref_mismatch" "$(cd "$ROOT" && gi "$RUNNER_REF" "$HEADSHA" "owner/repo/$REGP@refs/heads/ops/b25-stage2b-migration-tooling")"
tv "identity wrong branch" "b30_input_error=wrong_branch" "$(cd "$ROOT" && gi refs/heads/develop "$HEADSHA" "owner/repo/$REGP@$RUNNER_REF")"
tv "identity head mismatch" "b30_input_error=head_mismatch" "$(cd "$ROOT" && gi "$RUNNER_REF" 1111111111111111111111111111111111111111 "owner/repo/$REGP@$RUNNER_REF")"
tv "identity workflow ref mismatch" "b30_input_error=workflow_ref_mismatch" "$(cd "$ROOT" && gi "$RUNNER_REF" "$HEADSHA" "owner/repo/.github/workflows/other.yml@$RUNNER_REF")"
# scope: throwaway repository with a base commit and recovery files
G="$T/g"; mkdir -p "$G"; ( cd "$G" && git init -q && git config user.email t@example.invalid && git config user.name t && mkdir -p src .github/recovery/toolkit .github/workflows && echo p > src/product.ts && git add -A && git commit -qm base )
BASE="$(git -C "$G" rev-parse HEAD)"
( cd "$G" && printf '.github/recovery/ALLOWED_FILES\n.github/recovery/b30-runner-lib.sh\n.github/workflows/b25-stage1-inspection.yml\n' > .github/recovery/ALLOWED_FILES && echo l > .github/recovery/b30-runner-lib.sh && echo w > .github/workflows/b25-stage1-inspection.yml && git add -A && git commit -qm recovery )
gs() { ( cd "$G" && b30_guard_scope "$1" .github/recovery/ALLOWED_FILES 2>&1 | grep -oE '(b30_scope=ok|b30_input_error=[a-z_]+)' | head -1 ); }
tv "scope ok" "b30_scope=ok" "$(gs "$BASE")"
tv "scope base not ancestor" "b30_input_error=base_not_ancestor" "$(gs 0000000000000000000000000000000000000001)"
( cd "$G" && echo x > .github/recovery/extra.sh && git add -A && git commit -qm extra ); tv "scope extra file" "b30_input_error=scope_mismatch" "$(gs "$BASE")"
( cd "$G" && git reset -q --hard HEAD~1 && echo changed > src/product.ts && git add -A && git commit -qm prod ); tv "scope product file modified" "b30_input_error=scope_mismatch" "$(gs "$BASE")"
( cd "$G" && git reset -q --hard HEAD~1 && echo dirty > .github/recovery/b30-runner-lib.sh ); tv "scope dirty worktree" "b30_input_error=worktree_dirty" "$(gs "$BASE")"; ( cd "$G" && git checkout -q -- . )
( cd "$G" && printf '.github/recovery/ALLOWED_FILES\n.github/recovery/b30-runner-lib.sh\n.github/workflows/b25-stage1-inspection.yml\n.github/workflows/b30-recovery-runner.yml\n' > .github/recovery/ALLOWED_FILES && echo o > .github/workflows/b30-recovery-runner.yml && git add -A && git commit -qm oldpath )
tv "scope refuses the old workflow path even when it is listed (only the registered path may differ)" "b30_input_error=scope_outside_recovery" "$(gs "$BASE")"; ( cd "$G" && git reset -q --hard HEAD~1 )
P="$T/pins.txt"; printf '%s  %s\n' "$(sha256sum "$REC/b30-runner-lib.sh" | cut -c1-64)" "$REC/b30-runner-lib.sh" > "$P"
tv "pins ok" "b30_pins=ok b30_pinned_files=1" "$(b30_guard_pins "$P")"
printf '%s  %s\n' "0000000000000000000000000000000000000000000000000000000000000000" "$REC/b30-runner-lib.sh" > "$P"; tv "pins mismatch" "b30_input_error=pin_mismatch" "$(b30_guard_pins "$P")"
fs() { printf '%s' "$1" | b30_filter_summary >/dev/null 2>&1; echo $?; }
tv "filter accepts summary lines" "0" "$(fs $'B30_MODE=b30_recovery_check\nB30_RUNNER_RESULT=CHECK_OK\nB30_PRODUCT_COMMIT='"$PRODUCT_SHA"$'\nB30_SET_NAME=b30-20261102-120000\n')"
tv "filter rejects a free-text line" "1" "$(fs $'B30_MODE=b30_recovery_check\n[b30-backup] ERROR: something /opt/x\n')"
tv "filter rejects a 16-hex value (key id) in a non-commit key" "1" "$(fs $'B30_KEY_ID=0123456789abcdef\n')"
tv "filter rejects a 64-hex value" "1" "$(fs $'B30_DUMP=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n')"
tv "filter rejects an e-mail / path shaped value" "1" "$(fs $'B30_X=a@b.c\nB30_Y=/opt/thing\n')"
tv "filter rejects an env-assignment line" "1" "$(fs $'OBJECT_STORAGE_ENCRYPTION_KEY=abc\n')"

echo "== D. host bootstrap under the docker stub (REAL toolkit v1.2 + REAL repository dump script)"
APP="$T/app"; ( cd "$ROOT" && git worktree add -q --detach "$APP" "$PRODUCT_SHA" ) || { echo "FAIL - cannot create the product worktree"; exit 1; }
tv "app worktree = product commit, clean" "$PRODUCT_SHA 0" "$(git -C "$APP" rev-parse HEAD) $(git -C "$APP" status --porcelain | wc -l | tr -d ' ')"
VOL="$T/vol"; mkdir -p "$VOL"; chmod 700 "$VOL"
python3 -I - "$VOL" <<'PY'
import os,sys,json,uuid,secrets,struct
root=sys.argv[1]; kid=secrets.token_hex(8)
os.makedirs(os.path.join(root,"documents","1"),mode=0o700,exist_ok=True); os.makedirs(os.path.join(root,"documents"),mode=0o700,exist_ok=True)
os.chmod(os.path.join(root,"documents"),0o700)
for i in range(2):
    key=f"documents/1/{uuid.uuid4()}.bin"; hdr=json.dumps({"v":1,"k":kid,"n":secrets.token_hex(12),"c":"application/octet-stream","o":key}).encode()
    p=os.path.join(root,*key.split("/"))
    with open(p,"wb") as f: f.write(b"LCPO"+bytes([1])+struct.pack(">H",len(hdr))+hdr+secrets.token_bytes(64))
    os.chmod(p,0o600)
os.makedirs(os.path.join(root,"health"),mode=0o700,exist_ok=True); os.chmod(os.path.join(root,"health"),0o700)
hp=os.path.join(root,"health",str(uuid.uuid4()))
open(hp,"wb").write(b"ok"); os.chmod(hp,0o600)
print("fixture ok")
PY
voldigest() { ( cd "$VOL" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16 ); }
VOL0="$(voldigest)"
DUMP="$T/fake-dump.sql"; { echo "--"; echo "-- PostgreSQL database dump"; echo "--"; echo "SET client_encoding = 'UTF8';"; echo "CREATE TABLE public.storage_objects (id uuid);"; echo "ALTER TABLE public.storage_objects OWNER TO lcp_dev;"; echo "COPY public.storage_objects (id) FROM stdin;"; for i in $(seq 1 60); do head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; echo; done; echo '\.'; echo "--"; echo "-- PostgreSQL database dump complete"; echo "--"; echo '\unrestrict abc123'; } > "$DUMP"
BK="$T/backups"; ST="$T/state"; HM="$T/home"; HT="$T/hosttmp"; mkdir -p "$BK" "$ST" "$HM" "$HT"; chmod 700 "$BK" "$ST" "$HM" "$HT"; echo "$PRODUCT_SHA" > "$ST/current-deploy.sha"
INV="inventory_total=2 inventory_active=2 inventory_active_fs=2 inventory_active_fs_migrated=0 inventory_active_gcs=0 inventory_deleted=0 inventory_other_states=0"
SUMS_SHA="$(sha256sum "$KIT/SHA256SUMS" | cut -c1-64)"
mkpayload() { tar -cf "$T/payload.tar" --owner=0 --group=0 --numeric-owner -C "${1:-$KIT}" . && base64 -w0 "$T/payload.tar"; }
PAYLOAD="$(mkpayload)"
# run_host <mode> <start> <end> [NAME=value ...]  → OUT (filtered summary), RC, RAWOUT; mirrors the workflow's stream.
# TRANSPORT=file (default): standard input of `bash -s` is a regular file; TRANSPORT=pipe: a pipe, which is what sshd
# gives the remote shell. BOOT_OVERRIDE: another bootstrap file (negative control with the runner of 2026-11-22).
run_host() {
  local mode="$1" qs="$2" qe="$3"; shift 3
  local pins="${PIN_OVERRIDE:-$SUMS_SHA}" payload="${PAYLOAD_OVERRIDE:-$PAYLOAD}" phase
  # v1.3: the phase the workflow streams — empty in check mode, pre-copy by default in set mode; PHASE_SET overrides
  if [ "${PHASE_SET+x}" = x ]; then phase="$PHASE_SET"; elif [ "$mode" = b30_recovery_set ]; then phase=pre-copy; else phase=""; fi
  { printf 'MODE=%q\n' "$mode"; printf 'B30_PRODUCT_SHA=%q\n' "$PRODUCT_SHA"; printf 'B30_SUMS_SHA256=%q\n' "$pins"; printf 'QUIET_START=%q\n' "$qs"; printf 'QUIET_END=%q\n' "$qe"; printf 'B30_SET_PHASE=%q\n' "$phase"; printf 'DEPLOY_PATH=%q\n' "$APP"; printf 'B30_PAYLOAD_B64=%q\n' "$payload"; cat "${BOOT_OVERRIDE:-$REC/b30-host-bootstrap.sh}"; } > "$T/stream.sh"
  : > "$T/stub.log"
  local -a hostenv=(env -i PATH="$STUB:$PATH" HOME="$HM" BACKUP_DIR="$BK" STATE_DIR="$ST" TMPDIR="$HT" B31_STUB_LOG="$T/stub.log" B31_FAKE_VOLUME="$VOL" B31_FAKE_DUMP_SQL="$DUMP" B31_FP="$FP_PIN" B31_INV="$INV" B31_PRODUCT_SHA="$PRODUCT_SHA" "$@")
  # v1.4: the remote command the workflow gives the host (check: the coordinator's read; set: its LCP build operation);
  # REMOTE overrides it (negative controls), REMOTE_PRE wraps it (a nested namespace without the coordinator)
  local remote="${REMOTE:-}"; [ -n "$remote" ] || { [ "$mode" = b30_recovery_set ] && remote="$WF_SET" || remote="$WF_READ"; }
  local -a pre=(); [ -z "${REMOTE_PRE:-}" ] || pre=(unshare --mount --propagation private sh -c 'mount --bind "$1" /usr/local/sbin && shift && exec "$@"' sh "$REMOTE_PRE")
  if [ "${TRANSPORT:-file}" = pipe ]; then cat "$T/stream.sh" | "${pre[@]}" "${hostenv[@]}" bash -c "$remote" > "$T/host.out" 2>"$T/host.err"; RC="${PIPESTATUS[1]}"
  else "${pre[@]}" "${hostenv[@]}" bash -c "$remote" < "$T/stream.sh" > "$T/host.out" 2>"$T/host.err"; RC=$?; fi
  RAWOUT="$(cat "$T/host.out")"
  OUT="$(b30_filter_summary < "$T/host.out")"; FRC=$?
}
val() { printf '%s\n' "$OUT" | grep -E "^$1=" | head -1 | cut -d= -f2-; }
LOGS="$BK/recovery-sets/runner-logs"
hosttmp() { find "$HT" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '; }                      # host temp dirs left behind
incdir() { local s; s="$(ls -d "$BK"/recovery-sets/b30-*/.start 2>/dev/null | head -1)"; [ -n "$s" ] && dirname "$s"; }   # the pending incomplete set, if any
incfiles() { local d; d="$(incdir)"; [ -n "$d" ] && ls -A "$d" | sed -E 's/leadcapture-[0-9-]+/leadcapture/' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//'; }
dropinc() { local d; d="$(incdir)"; [ -n "$d" ] && rm -rf "$d"; return 0; }                # test cleanup only
nresult() { grep -c '^B30_RUNNER_RESULT=' "$T/host.out"; }
nextsec() { sleep 1.1; }                                                                   # set names carry a one-second stamp
echo "-- D1 check mode positive"
run_host b30_recovery_check "" ""
tv "D1 exit 0" 0 "$RC"; tv "D1 filter accepted every line" 0 "$FRC"; tv "D1 result" CHECK_OK "$(val B30_RUNNER_RESULT)"
tv "D1 preconditions" ok "$(val B30_PRECONDITIONS)"; tv "D1 existing dumps" 0 "$(val B30_EXISTING_DUMPS)"; tv "D1 toolkit verified" verified "$(val B30_TOOLKIT)"; tv "D1 toolkit files" 6 "$(val B30_TOOLKIT_FILES)"
tv "D1 product commit reported" "$PRODUCT_SHA" "$(val B30_PRODUCT_COMMIT)"; tv "D1 keep/expected/phase" "1000 4 pre-copy" "$(val B30_KEEP) $(val B30_EXPECTED_UNREGISTERED) $(val B30_SET_PHASE)"
tv "D1 host stderr empty" 0 "$(wc -c < "$T/host.err")"
EXP_CHECK="B30_MODE=b30_recovery_check
B30_PRODUCT_COMMIT=$PRODUCT_SHA
B30_TOOLKIT=verified
B30_TOOLKIT_FILES=6
B30_CHECK_EXIT=0
B30_PRECONDITIONS=ok
B30_EXISTING_DUMPS=0
B30_KEEP=1000
B30_EXPECTED_UNREGISTERED=4
B30_SET_PHASE=pre-copy
B30_RAW_LOG=retained
B30_RUNNER_RESULT=CHECK_OK"
t "D1 check-mode summary is exactly the one the hosted check runs returned (same lines, same order)" test "$EXP_CHECK" = "$RAWOUT"
tv "D1 check mode makes six client calls, none of them an exec; host temp dir removed" "6 0 0" "$(wc -l < "$T/stub.log" | tr -d ' ') $(grep -cE '(^| )exec( |$)' "$T/stub.log") $(hosttmp)"
tv "D1 raw log retained on the host, mode 600" "600" "$(stat -c %a "$LOGS"/b30-b30_recovery_check-*.log 2>/dev/null | head -1)"
tv "D1 nothing created in the backup dir besides runner-logs" "" "$(cd "$BK" && find . -mindepth 1 ! -path './recovery-sets' ! -path './recovery-sets/runner-logs*' | tr '\n' ' ')"
tv "D1 volume unchanged" "$VOL0" "$(voldigest)"
tv "D1 live volume mounted only read-only (inspect is a read)" 0 "$(grep 'card-scanner-pro_objectdata' "$T/stub.log" | grep -v '^volume inspect' | grep -vc ':/src:ro' )"
t "D1 no raw toolkit line in stdout" bash -c "! grep -q '\[b30-backup\]' '$T/host.out'"
echo "-- D2 set mode positive (window around the current time, as a real dispatch would be)"
WS="$(date -u -d '-30 min' +%Y-%m-%dT%H:%MZ)"; WE="$(date -u -d '+60 min' +%Y-%m-%dT%H:%MZ)"
run_host b30_recovery_set "$WS" "$WE"
tv "D2 exit 0" 0 "$RC"; tv "D2 filter accepted" 0 "$FRC"; tv "D2 result" SET_VERIFIED "$(val B30_RUNNER_RESULT)"; tv "D2 marker" VERIFIED "$(val B30_SET_MARKER)"
tv "D2 set exit" 0 "$(val B30_SET_EXIT)"; t "D2 set name shape" bash -c "[[ '$(val B30_SET_NAME)' =~ ^b30-[0-9]{8}-[0-9]{6}$ ]]"
tv "D2 inventory counts" "2 2 2 0 0 0 0" "$(val B30_INV_TOTAL) $(val B30_INV_ACTIVE) $(val B30_INV_ACTIVE_FS) $(val B30_INV_ACTIVE_FS_MIGRATED) $(val B30_INV_ACTIVE_GCS) $(val B30_INV_DELETED) $(val B30_INV_OTHER_STATES)"
tv "D2 checks" "MATCH OK MATCH valid none MATCH single" "$(val B30_FINGERPRINT) $(val B30_SHA256SUMS) $(val B30_TENANT_FILES) $(val B30_HEADERS) $(val B30_SYMLINKS) $(val B30_ARCHIVE_FILES) $(val B30_KEY_ID)"
tv "D2 archive regular = tenant + health" "3 2 1" "$(val B30_ARCHIVE_REGULAR) $(val B30_VOLUME_TENANT_FILES) $(val B30_VOLUME_HEALTH_FILES)"
tv "D2 window sets existing before" 0 "$(val B30_WINDOW_SETS_EXISTING)"
tv "D2 one result line; one dump call and two queries in the session; host temp dir removed" "1 1 2 0" "$(nresult) $(grep -c 'exec -T postgres sh -c exec pg_dump' "$T/stub.log") $(grep -c 'exec -T postgres sh -c exec psql' "$T/stub.log") $(hosttmp)"
SET1="$(ls -d "$BK"/recovery-sets/b30-* | head -1)"; t "D2 set directory with SHA256SUMS" bash -c "cd '$SET1' && sha256sum -c --quiet SHA256SUMS"
tv "D2 manifest set_phase / expected" "pre-copy 4" "$(grep -E '^set_phase=' "$SET1"/recovery-*.txt | cut -d= -f2) $(grep -E '^expected_unregistered_before_copy=' "$SET1"/recovery-*.txt | cut -d= -f2)"
tv "D2 volume unchanged" "$VOL0" "$(voldigest)"
tv "D2 one published dump (KEEP=1000, nothing pruned)" 1 "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
t "D2 no key id / 64-hex / path / e-mail in the summary" bash -c "! grep -qE '[0-9a-f]{16}' <(printf '%s\n' \"\$1\" | grep -v B30_PRODUCT_COMMIT) && ! grep -qE '/opt/|/home/|@' <<<\"\$1\"" _ "$OUT"
t "D2 raw log contains the envelope key id line but the summary does not" bash -c "grep -q 'envelope_key_id=' '$LOGS'/b30-b30_recovery_set-*.log && ! grep -q 'envelope_key_id' <<<'$OUT'"
echo "-- D3 second execution in the same window"
run_host b30_recovery_set "$WS" "$WE"
tv "D3 refused" REFUSED_window_already_used "$(val B30_RUNNER_RESULT)"; tv "D3 exit 1" 1 "$RC"; tv "D3 existing sets in window" 1 "$(val B30_WINDOW_SETS_EXISTING)"
tv "D3 no second set created" 1 "$(ls -d "$BK"/recovery-sets/b30-* | wc -l | tr -d ' ')"
tv "D3 no second dump taken, no client call that reaches the database, host temp dir removed" "1 0 0" "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ') $(grep -cE '(^| )exec( |$)' "$T/stub.log") $(hosttmp)"
echo "-- D4 tampered toolkit payload"
mkdir -p "$T/kit2" && cp "$KIT"/* "$T/kit2"/ && printf '\n# tampered\n' >> "$T/kit2/b30-backup-set.sh"
PAYLOAD_OVERRIDE="$(mkpayload "$T/kit2")" run_host b30_recovery_check "" ""; tv "D4 refused hash mismatch" REFUSED_toolkit_hash_mismatch "$(val B30_RUNNER_RESULT)"; unset PAYLOAD_OVERRIDE
echo "-- D5 wrong toolkit pin"
PIN_OVERRIDE="0000000000000000000000000000000000000000000000000000000000000000" run_host b30_recovery_check "" ""; tv "D5 refused pin mismatch" REFUSED_toolkit_pin_mismatch "$(val B30_RUNNER_RESULT)"; unset PIN_OVERRIDE
echo "-- D6 extra file in the payload"
rm -rf "$T/kit3" && mkdir -p "$T/kit3" && cp "$KIT"/* "$T/kit3"/ && echo x > "$T/kit3/extra.sh"
PAYLOAD_OVERRIDE="$(mkpayload "$T/kit3")" run_host b30_recovery_check "" ""; tv "D6 refused extra entries" REFUSED_toolkit_extra_entries "$(val B30_RUNNER_RESULT)"; unset PAYLOAD_OVERRIDE
echo "-- D7 stale temporary dump present"
: > "$BK/.leadcapture-20261101.XXXX.tmp"; run_host b30_recovery_check "" ""
tv "D7 check failed" CHECK_FAILED "$(val B30_RUNNER_RESULT)"; tv "D7 class" stale_artifacts "$(val B30_FAILURE_CLASS)"; t "D7 stale file NOT deleted" test -e "$BK/.leadcapture-20261101.XXXX.tmp"; rm -f "$BK/.leadcapture-20261101.XXXX.tmp"
echo "-- D8 orphan sidecar present"
echo "0000000000000000000000000000000000000000000000000000000000000000  leadcapture-20261101-030000.sql.gz" > "$BK/leadcapture-20261101-030000.sql.gz.sha256"; run_host b30_recovery_check "" ""
tv "D8 class" orphan_sidecar "$(val B30_FAILURE_CLASS)"; t "D8 orphan NOT deleted" test -e "$BK/leadcapture-20261101-030000.sql.gz.sha256"; rm -f "$BK/leadcapture-20261101-030000.sql.gz.sha256"
echo "-- D9 retention-pruning candidates (1000 existing dumps, KEEP=1000)"
mkdir -p "$T/many"; for i in $(seq 1 999); do d="$(printf '2025%02d%02d-%04d' $(( (i-1)/28%12+1 )) $(( (i-1)%28+1 )) $((i%2400)))"; printf 'x' | gzip -c > "$T/many/leadcapture-$d.sql.gz"; ( cd "$T/many" && sha256sum "leadcapture-$d.sql.gz" > "leadcapture-$d.sql.gz.sha256" ); done
mv "$T/many"/leadcapture-* "$BK"/; n0="$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
run_host b30_recovery_check "" ""; tv "D9 class" retention_candidates "$(val B30_FAILURE_CLASS)"; tv "D9 dump count unchanged" "$n0" "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
rm -f "$BK"/leadcapture-2025*; tv "D9 cleanup leaves the real dump" 1 "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
echo "-- D10 incomplete set pending"
mkdir -p "$BK/recovery-sets/b30-20261101-010101" && : > "$BK/recovery-sets/b30-20261101-010101/.start"; run_host b30_recovery_check "" ""
tv "D10 class" incomplete_set "$(val B30_FAILURE_CLASS)"; t "D10 incomplete set NOT deleted" test -e "$BK/recovery-sets/b30-20261101-010101/.start"; rm -rf "$BK/recovery-sets/b30-20261101-010101"
echo "-- D11 Stage 2B copy lock present"
: > "$HM/.b25-stage2b-copy.lock"; run_host b30_recovery_check "" ""; tv "D11 class" lock "$(val B30_FAILURE_CLASS)"; rm -f "$HM/.b25-stage2b-copy.lock"
echo "-- D12 migrate container running"
run_host b30_recovery_check "" "" B31_PS_IMAGES="cardscanner/migrate:b25-stage2b-${PRODUCT_SHA:0:12}"; tv "D12 class" migrate_container "$(val B30_FAILURE_CLASS)"
echo "-- D13 docker missing on the host"
mkdir -p "$T/nodocker"; for b in bash sh git tar gzip gunzip zcat sha256sum find ls cat grep awk sed cut tr head tail wc stat date mktemp chmod mkdir rm cp ln df basename dirname od id base64 sort env printf true false flock touch seq; do p=""; for d in /usr/bin /bin /usr/local/bin; do [ -x "$d/$b" ] && { p="$d/$b"; break; }; done; [ -n "$p" ] || p="$(type -P $b 2>/dev/null || true)"; [ -n "$p" ] && ln -s "$p" "$T/nodocker/$b" 2>/dev/null; done   # the system binary itself, never a wrapper earlier in PATH
run_host b30_recovery_check "" "" PATH="$T/nodocker"
tv "D13 check failed closed without docker" CHECK_FAILED "$(val B30_RUNNER_RESULT)"; t "D13 class services/other" bash -c "[[ '$(val B30_FAILURE_CLASS)' =~ ^(services|other|volume)$ ]]"
tv "D13 host temp dir removed on that failure too" 0 "$(hosttmp)"
echo "-- D14 backup failure mid-set (dump stream missing) → incomplete set preserved"
rm -rf "$BK"/recovery-sets/b30-2*; run_host b30_recovery_set 2026-11-02T14:00Z 2026-11-02T15:00Z B31_FAKE_DUMP_SQL=/nonexistent
tv "D14 result" SET_INCOMPLETE "$(val B30_RUNNER_RESULT)"; tv "D14 marker" INCOMPLETE "$(val B30_SET_MARKER)"; t "D14 class dump" bash -c "[[ '$(val B30_FAILURE_CLASS)' =~ ^(dump_failed|dump_invalid)$ ]]"
t "D14 incomplete set kept with .start" bash -c "ls -d '$BK'/recovery-sets/b30-*/.start >/dev/null"; tv "D14 exit 2" 2 "$RC"
INC="$(ls -d "$BK"/recovery-sets/b30-*/.start | head -1)"; rm -rf "$(dirname "$INC")"
echo "-- D15 active backup lock (nightly cron running)"
( exec 9>"$BK/.backup.lock"; flock 9; sleep 20 ) & LOCKPID=$!; sleep 0.5
run_host b30_recovery_set 2026-11-02T15:00Z 2026-11-02T16:00Z
tv "D15 result" SET_INCOMPLETE "$(val B30_RUNNER_RESULT)"; tv "D15 class" backup_running "$(val B30_FAILURE_CLASS)"; kill $LOCKPID 2>/dev/null; wait $LOCKPID 2>/dev/null
INC="$(ls -d "$BK"/recovery-sets/b30-*/.start 2>/dev/null | head -1)"; [ -n "$INC" ] && rm -rf "$(dirname "$INC")"
echo "-- D16 bootstrap refusals on malformed streamed variables"
run_host b30_recovery_copy "" ""; tv "D16 bad mode" REFUSED_bad_mode "$(val B30_RUNNER_RESULT)"
run_host b30_recovery_check 2026-11-02T12:00Z 2026-11-02T13:00Z; tv "D16 window in check mode" REFUSED_window_in_check_mode "$(val B30_RUNNER_RESULT)"
run_host b30_recovery_set 2026-11-02T12:00 2026-11-02T13:00Z; tv "D16 malformed window" REFUSED_bad_window "$(val B30_RUNNER_RESULT)"
run_host b30_recovery_set 2026-11-02T13:00Z 2026-11-02T12:00Z; tv "D16 inverted window" REFUSED_bad_window "$(val B30_RUNNER_RESULT)"
echo "-- D17 summarizer never passes raw text"
eval "$(sed -n '/^# ---- allow-listed summarizer/,/^# ---- 1\. the reviewed CHECK_ONLY/p' "$REC/b30-host-bootstrap.sh" | sed '1d;$d' | sed 's/^out() .*//')"; out() { printf '%s\n' "$*"; }
RAWX="$T/raw.log"; { echo "[b30-backup] 2026-11-02T12:00:00Z ERROR: named volume card-scanner-pro_objectdata not found /opt/secret/path user@example.com gs://bucket/key"; echo "volume_tenant_files=2 volume_health_files=1 volume_magic_ok=2 volume_header_bad=0 volume_symlinks=0 volume_key_ids=1 envelope_key_id=0123456789abcdef"; echo "dump_sha256=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"; echo "[b30-backup] fingerprint: MATCH"; echo "[b30-backup] envelope key id: single (recorded in the manifest)"; echo "[b30-backup] RECOVERY SET VERIFIED: b30-20261102-120000"; } > "$RAWX"
SUMX="$(summarize_set "$RAWX"; echo "B30_FAILURE_CLASS=$(classify_error "$RAWX")")"
t "D17 summary lines all allow-listed" bash -c "printf '%s\n' \"\$1\" | b30_filter_summary >/dev/null" _ "$SUMX"
t "D17 no path / e-mail / bucket / key id / digest in the summary" bash -c "! grep -qE '/opt|@|gs://|0123456789abcdef' <<<\"\$1\"" _ "$SUMX"
tv "D17 error classified as a fixed token" volume "$(printf '%s\n' "$SUMX" | grep '^B30_FAILURE_CLASS=' | cut -d= -f2)"
tv "D17 key id reported as single, never the value" single "$(printf '%s\n' "$SUMX" | grep '^B30_KEY_ID=' | cut -d= -f2)"
echo "-- D18 no mutation of the fixture volume across all scenarios"
tv "D18 volume digest unchanged" "$VOL0" "$(voldigest)"
tv "D18 stub docker never asked to write the live volume (no rw mount)" 0 "$(grep -c -- '-v card-scanner-pro_objectdata:/src ' "$T/stub.log")"

echo "-- D19 the two corrections after the set run of 2026-11-22 are in place (statics)"
BOOT="$REC/b30-host-bootstrap.sh"; SETSH="$KIT/b30-backup-set.sh"
tv "D19 the bootstrap starts the toolkit twice, both times with standard input detached" "2 2" "$(grep -cE 'bash \./b30-backup-set\.sh \)' "$BOOT") $(grep -cE 'bash \./b30-backup-set\.sh \) </dev/null >>"\$RAW" 2>&1; (check|set)_rc=\$\?$' "$BOOT")"
d19_wrapper() { [ "$(grep -c '^b30_bootstrap() {$' "$BOOT")" = 1 ] && [ "$(grep -c '^b30_bootstrap </dev/null; exit 2$' "$BOOT")" = 1 ] && [ "$(grep -c 'b30_bootstrap </dev/null' "$BOOT")" = 1 ] && [ "$(grep -v '^[[:space:]]*$' "$BOOT" | tail -1)" = 'b30_bootstrap </dev/null; exit 2' ] && [ "$(awk '/^b30_bootstrap\(\) \{$/{f=1} !f && !/^#/ && !/^[[:space:]]*$/ && !/^set -uo pipefail$/ && !/^umask 077$/' "$BOOT" | wc -l | tr -d ' ')" = 0 ]; }
t "D19 the bootstrap body is one function, called once on the last line with standard input detached and followed by exit; nothing but set/umask runs before it is complete" d19_wrapper
d19_exec_first() { local a b; a="$(grep -n '^exec </dev/null$' "$SETSH" | head -1 | cut -d: -f1)"; b="$(grep -n '^log "B30 recovery backup set — preconditions"$' "$SETSH" | head -1 | cut -d: -f1)"; [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ] && [ "$(grep -c '^exec </dev/null$' "$SETSH")" = 1 ]; }
t "D19 the set script detaches its own standard input once, before its first command" d19_exec_first
d19_pgq() { local l; l="$(grep -E '^pgq\(\) ' "$SETSH")"; [ "$(printf '%s\n' "$l" | grep -c .)" = 1 ] && [[ "$l" == *'exec psql -X -q -tA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "set default_transaction_read_only = on" -c "$1"'* ]]; }
t "D19 pgq: no psqlrc, quiet, tuples only, ON_ERROR_STOP, read-only transaction, one statement" d19_pgq
d19_shape() { grep -qF '[[ "$fp" =~ ^[0-9a-f]{32}$ ]] || fail "schema fingerprint unreadable"' "$SETSH" && grep -qF '[[ "$inv" =~ ^inventory_total=[0-9]+ ]] || fail "inventory counts unreadable"' "$SETSH"; }
t "D19 the shape checks that refused the contaminated answers are unchanged" d19_shape
# client calls that keep standard input attached: `compose exec` / `docker exec -i` / `run -i`. Allowed in the runner's own
# files: exactly one, pgq's `compose exec -T` in the set script (the dump call lives in the repository's backup script).
code() { grep -v '^[[:space:]]*#' "$1"; }
tv "D19 attached client calls in the runner's own files: bootstrap 0; set script 1, and that one is pgq's compose exec -T" "0 1 1" "$(code "$BOOT" | grep -cE '(compose|docker)[^|]* exec( |$)') $(code "$SETSH" | grep -cE '(compose|docker)[^|]* exec( |$)') $(code "$SETSH" | grep -cE '^pgq\(\) \{ compose exec -T postgres ')"
tv "D19 no -i / --interactive / --attach on any client call in the bootstrap or the set script" 0 "$(cat <(code "$BOOT") <(code "$SETSH") | grep -cE '(docker|compose)[^|]* (run|exec)[^|]* (-i|-it|-ti|--interactive|--attach)( |$)')"
tv "D19 read-back helper and key-id script byte-identical to those of 2b316ee and 3225ce2" "b50acc0695c0ef8811a4c3fea7a7ee7216fcd63705261f8d72357e40d074a27c 91e647ef84ca454dcd20e4d3939bb2bdf247601582002e1eff21e2f024d462d0" "$(sha256sum "$KIT/b30-readback.ts" "$KIT/b30-keyid-owner.sh" | cut -c1-64 | tr '\n' ' ' | sed 's/ $//')"
# (the restore rehearsal = the A3 correction with the product pin changed, and the library = 2b316ee's plus the phase
#  selection: proven line by line in section R)

echo "-- D20 stream through a pipe (what sshd gives the remote shell): check and set reach their result logic"
TRANSPORT=pipe; run_host b30_recovery_check "" ""
tv "D20 check over a pipe: result / exit / result lines / host temp dir" "CHECK_OK 0 1 0" "$(val B30_RUNNER_RESULT) $RC $(nresult) $(hosttmp)"
nextsec; run_host b30_recovery_set 2026-11-06T12:00Z 2026-11-06T13:00Z
tv "D20 set over a pipe: result / marker / set exit / exit / result lines / host temp dir" "SET_VERIFIED VERIFIED 0 0 1 0" "$(val B30_RUNNER_RESULT) $(val B30_SET_MARKER) $(val B30_SET_EXIT) $RC $(nresult) $(hosttmp)"
tv "D20 checks" "MATCH OK MATCH valid none MATCH single" "$(val B30_FINGERPRINT) $(val B30_SHA256SUMS) $(val B30_TENANT_FILES) $(val B30_HEADERS) $(val B30_SYMLINKS) $(val B30_ARCHIVE_FILES) $(val B30_KEY_ID)"
tv "D20 one dump call and two queries in the session (each of them reads standard input to its end under this stub)" "1 2" "$(grep -c 'exec -T postgres sh -c exec pg_dump' "$T/stub.log") $(grep -c 'exec -T postgres sh -c exec psql' "$T/stub.log")"
D20SET="$(ls -dt "$BK"/recovery-sets/b30-2* | head -1)"
d20_manifest() { local m; m="$(ls "$D20SET"/recovery-*.txt | head -1)"; [ "$(grep -cE '^schema_fingerprint=[0-9a-f]{32}$' "$m")" = 1 ] && [ "$(grep -cE '^inventory_total=[0-9]+$' "$m")" = 1 ] && ! grep -q 'SET' "$m" && ! grep -qvE '^[a-z_0-9]+=.+' "$m"; }
t "D20 manifest: fingerprint exactly 32 hexadecimal characters, inventory lines exact, no command tag, name=value only" d20_manifest
unset TRANSPORT

echo "-- D21 worst case: EVERY client call reads standard input to its end (both transports, success and failure)"
for tr in file pipe; do TRANSPORT="$tr"; run_host b30_recovery_check "" "" B31_DRAIN_ALL=1; tv "D21 check ($tr): result / exit / result lines" "CHECK_OK 0 1" "$(val B30_RUNNER_RESULT) $RC $(nresult)"; done
n=7; for tr in file pipe; do TRANSPORT="$tr"; nextsec; run_host b30_recovery_set "2026-11-0${n}T12:00Z" "2026-11-0${n}T13:00Z" B31_DRAIN_ALL=1
  tv "D21 set ($tr): result / exit / result lines / host temp dir" "SET_VERIFIED 0 1 0" "$(val B30_RUNNER_RESULT) $RC $(nresult) $(hosttmp)"; n=$((n + 1)); done
TRANSPORT=pipe; nextsec; run_host b30_recovery_set 2026-11-09T12:00Z 2026-11-09T13:00Z B31_DRAIN_ALL=1 B31_FAKE_DUMP_SQL=/nonexistent
tv "D21 failing set (pipe): the failure is REPORTED — result / marker / exit / result lines / host temp dir" "SET_INCOMPLETE INCOMPLETE 2 1 0" "$(val B30_RUNNER_RESULT) $(val B30_SET_MARKER) $RC $(nresult) $(hosttmp)"
t "D21 incomplete set kept" test -n "$(incdir)"; dropinc; unset TRANSPORT

echo "-- D22 a query answer that carries a psql command tag is refused, never accepted (the failure of 2026-11-22, now reported)"
nd0="$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
TRANSPORT=pipe; nextsec; run_host b30_recovery_set 2026-11-10T12:00Z 2026-11-10T13:00Z B31_PSQL_TAG=1
tv "D22 result / marker / class / exit / result lines" "SET_INCOMPLETE INCOMPLETE db_facts 2 1" "$(val B30_RUNNER_RESULT) $(val B30_SET_MARKER) $(val B30_FAILURE_CLASS) $RC $(nresult)"
tv "D22 incomplete set preserved exactly as on the host: .start + dump + sidecar" ".start leadcapture.sql.gz leadcapture.sql.gz.sha256" "$(incfiles)"
tv "D22 the dump taken before the failure stays published (one more, nothing pruned); host temp dir removed" "$((nd0 + 1)) 0" "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ') $(hosttmp)"
run_host b30_recovery_check "" ""; tv "D22 next session refuses while that set is pending" "CHECK_FAILED incomplete_set 2" "$(val B30_RUNNER_RESULT) $(val B30_FAILURE_CLASS) $RC"
nextsec; run_host b30_recovery_set 2026-11-12T12:00Z 2026-11-12T13:00Z; tv "D22 a set session refuses too, before any dump" "CHECK_FAILED incomplete_set 2 $((nd0 + 1))" "$(val B30_RUNNER_RESULT) $(val B30_FAILURE_CLASS) $RC $(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"
t "D22 the pending set is still there, untouched by the refusals" test ".start leadcapture.sql.gz leadcapture.sql.gz.sha256" = "$(incfiles)"; dropinc; unset TRANSPORT

echo "-- D23 negative control: the runner as dispatched on 2026-11-22 under the same stub shows both defects"
OLD="62f3dea50206eedb8ad1ca82a1e1dc91d93ec0f3"
if git -C "$ROOT" cat-file -e "$OLD:.github/recovery/b30-host-bootstrap.sh" 2>/dev/null; then
  mkdir -p "$T/old/kit"; git -C "$ROOT" show "$OLD:.github/recovery/b30-host-bootstrap.sh" > "$T/old/bootstrap.sh"
  for f in $(git -C "$ROOT" ls-tree --name-only "$OLD" .github/recovery/toolkit/); do git -C "$ROOT" show "$OLD:$f" > "$T/old/kit/$(basename "$f")"; done
  BOOT_OVERRIDE="$T/old/bootstrap.sh"; PAYLOAD_OVERRIDE="$(mkpayload "$T/old/kit")"; PIN_OVERRIDE="$(sha256sum "$T/old/kit/SHA256SUMS" | cut -c1-64)"
  # v1.3: that runner is pinned to product 6a8dad1 — it runs against a 6a8dad1 app worktree, state and fingerprint
  SAVE_PRODUCT="$PRODUCT_SHA"; SAVE_FP="$FP_PIN"; SAVE_APP="$APP"; SAVE_ST="$ST"
  PRODUCT_SHA=6a8dad1fe161dc1b31041794e5e3532e9f13327c; FP_PIN=30c4ecbd867cd2cd59abcb58581ecb04; APP="$T/app-6a8dad1"; ST="$T/state-6a8dad1"
  ( cd "$ROOT" && git worktree add -q --detach "$APP" "$PRODUCT_SHA" ); mkdir -p "$ST"; chmod 700 "$ST"; echo "$PRODUCT_SHA" > "$ST/current-deploy.sha"
  run_host b30_recovery_check "" ""; tv "D23 old runner, check mode: unaffected (no client call of check mode reads standard input)" "CHECK_OK 0" "$(val B30_RUNNER_RESULT) $RC"
  for tr in file pipe; do TRANSPORT="$tr"; nextsec; run_host b30_recovery_set "2026-11-1$([ "$tr" = file ] && echo 3 || echo 4)T12:00Z" "2026-11-1$([ "$tr" = file ] && echo 3 || echo 4)T13:00Z"
    tv "D23 old runner, set mode ($tr): no result line, last line B30_SET_PHASE=pre-copy, exit 0 — the run of 2026-11-22" "0 B30_SET_PHASE=pre-copy 0" "$(nresult) $(tail -1 "$T/host.out") $RC"
    tv "D23 old runner ($tr): incomplete set with .start + dump + sidecar; host temp dir left behind" ".start leadcapture.sql.gz leadcapture.sql.gz.sha256 1" "$(incfiles) $(hosttmp)"
    t "D23 old runner ($tr): host log records the unreadable fingerprint" grep -q 'ERROR: schema fingerprint unreadable' "$(ls -t "$LOGS"/b30-b30_recovery_set-*.log | head -1)"
    dropinc; find "$HT" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  done
  unset BOOT_OVERRIDE PAYLOAD_OVERRIDE PIN_OVERRIDE TRANSPORT
  git -C "$ROOT" worktree remove --force "$APP" >/dev/null 2>&1; rm -rf "$ST"
  PRODUCT_SHA="$SAVE_PRODUCT"; FP_PIN="$SAVE_FP"; APP="$SAVE_APP"; ST="$SAVE_ST"
  tv "D23 the pins of record are back in force after the negative control" "$PRODUCT_SHA $FP_PIN" "$(pin B30_PRODUCT_SHA) $(sed -n 's/^readonly B30_SCHEMA_FINGERPRINT="\(.*\)"$/\1/p' "$KIT/b30-backup-set.sh")"
else echo "note - commit $OLD not available in this checkout: negative control skipped"; fi

echo "-- D24 a stream that arrives incomplete runs nothing (no partial session)"
ns0="$(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ')"; nd0="$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')"; nl0="$(ls "$LOGS" | wc -l | tr -d ' ')"
run_cut() { # <bytes kept after the start of the bootstrap text> <transport> → RC, host.out; the stream of a set-mode session, cut short
  local keep="$1" tr="$2" pre
  { printf 'MODE=%q\n' b30_recovery_set; printf 'B30_PRODUCT_SHA=%q\n' "$PRODUCT_SHA"; printf 'B30_SUMS_SHA256=%q\n' "$SUMS_SHA"; printf 'QUIET_START=%q\n' 2026-11-19T12:00Z; printf 'QUIET_END=%q\n' 2026-11-19T13:00Z; printf 'B30_SET_PHASE=%q\n' pre-copy; printf 'DEPLOY_PATH=%q\n' "$APP"; printf 'B30_PAYLOAD_B64=%q\n' "$PAYLOAD"; } > "$T/pre.sh"
  pre="$(wc -c < "$T/pre.sh" | tr -d ' ')"; cat "$T/pre.sh" "$REC/b30-host-bootstrap.sh" | head -c "$((pre + keep))" > "$T/stream.sh"; : > "$T/stub.log"
  local -a hostenv=(env -i PATH="$STUB:$PATH" HOME="$HM" BACKUP_DIR="$BK" STATE_DIR="$ST" TMPDIR="$HT" B31_STUB_LOG="$T/stub.log" B31_FAKE_VOLUME="$VOL" B31_FAKE_DUMP_SQL="$DUMP" B31_FP="$FP_PIN" B31_INV="$INV" B31_PRODUCT_SHA="$PRODUCT_SHA")
  if [ "$tr" = pipe ]; then cat "$T/stream.sh" | "${hostenv[@]}" bash -c "$WF_SET" > "$T/host.out" 2>"$T/host.err"; RC="${PIPESTATUS[1]}"; else "${hostenv[@]}" bash -c "$WF_SET" < "$T/stream.sh" > "$T/host.out" 2>"$T/host.err"; RC=$?; fi
}
BSZ="$(wc -c < "$REC/b30-host-bootstrap.sh" | tr -d ' ')"
# cut points: in the middle of the file; right after the line that starts the set run (where the session of 2026-11-22
# lost its stream); just before the single call on the last line (the function complete, never called)
CUT_SET="$(grep -b -n 'bash ./b30-backup-set.sh ) </dev/null >>"$RAW" 2>&1; set_rc=' "$REC/b30-host-bootstrap.sh" | head -1 | cut -d: -f2)"; CUT_SET=$((CUT_SET + 150))
CUT_CALL="$(grep -b -n '^b30_bootstrap </dev/null; exit 2$' "$REC/b30-host-bootstrap.sh" | head -1 | cut -d: -f2)"
for cut in "$((BSZ / 2))" "$CUT_SET" "$CUT_CALL"; do for tr in file pipe; do
  run_cut "$cut" "$tr"
  tv "D24 cut at byte $cut of $BSZ ($tr): no output (so no result line: a failed run), no client call, no set, no dump, no log, no temp dir" "0 0 $ns0 $nd0 $nl0 0" "$(wc -c < "$T/host.out" | tr -d ' ') $(wc -l < "$T/stub.log" | tr -d ' ') $(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ') $(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ') $(ls "$LOGS" | wc -l | tr -d ' ') $(hosttmp)"
done; done
nextsec; run_cut "$BSZ" pipe; tv "D24 control: the same stream complete runs a normal session" "1 SET_VERIFIED" "$(nresult) $(grep '^B30_RUNNER_RESULT=' "$T/host.out" | cut -d= -f2)"

echo "-- D25 no mutation of the fixture volume by D19–D24"
tv "D25 volume digest unchanged" "$VOL0" "$(voldigest)"

echo "-- D26 v1.3: a POST-COPY set (the phase streamed by the runner selects expected unregistered 0)"
nextsec; ns0="$(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ')"
TRANSPORT=pipe; PHASE_SET=post-copy; run_host b30_recovery_set 2026-11-21T12:00Z 2026-11-21T13:00Z; unset PHASE_SET TRANSPORT
tv "D26 result / marker / set exit / exit / result lines / host temp dir" "SET_VERIFIED VERIFIED 0 0 1 0" "$(val B30_RUNNER_RESULT) $(val B30_SET_MARKER) $(val B30_SET_EXIT) $RC $(nresult) $(hosttmp)"
tv "D26 summary: keep / expected unregistered / phase" "1000 0 post-copy" "$(val B30_KEEP) $(val B30_EXPECTED_UNREGISTERED) $(val B30_SET_PHASE)"
D26SET="$(ls -dt "$BK"/recovery-sets/b30-2* | head -1)"; D26MAN="$(ls "$D26SET"/recovery-*.txt | head -1)"
tv "D26 one more set; its manifest records post-copy, expected 0" "$((ns0 + 1)) post-copy 0" "$(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ') $(grep -E '^set_phase=' "$D26MAN" | cut -d= -f2) $(grep -E '^expected_unregistered_before_copy=' "$D26MAN" | cut -d= -f2)"
t "D26 the host log records the phase and both toolkit runs ran with expected_unregistered=0" bash -c "f=\$(ls -t '$LOGS'/b30-b30_recovery_set-*.log | head -1); grep -q 'set_phase=post-copy\$' \"\$f\" && [ \"\$(grep -c 'preconditions OK (.* set_phase=post-copy expected_unregistered=0 ' \"\$f\")\" = 2 ]"
t "D26 every summary line allow-listed" test "$FRC" = 0
echo "-- D27 v1.3: phase refusals (before anything reaches docker)"
for c in "b30_recovery_set|post|REFUSED_bad_set_phase" "b30_recovery_set|PRE-COPY|REFUSED_bad_set_phase" "b30_recovery_set||REFUSED_bad_set_phase" "b30_recovery_set|post-copy x|REFUSED_bad_set_phase" "b30_recovery_check|pre-copy|REFUSED_set_phase_in_check_mode" "b30_recovery_check|post-copy|REFUSED_set_phase_in_check_mode"; do
  IFS='|' read -r m ph want <<<"$c"; ws=""; we=""; [ "$m" = b30_recovery_set ] && { ws=2026-11-22T12:00Z; we=2026-11-22T13:00Z; }
  ns0="$(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ')"; PHASE_SET="$ph"; run_host "$m" "$ws" "$we"; unset PHASE_SET
  tv "D27 $m with phase '$ph': result / exit / client calls / new sets / host temp dir" "$want 1 0 0 0" "$(val B30_RUNNER_RESULT) $RC $(wc -l < "$T/stub.log" | tr -d ' ') $(( $(ls -d "$BK"/recovery-sets/b30-2* | wc -l | tr -d ' ') - ns0 )) $(hosttmp)"
done
echo "-- D28 no mutation of the fixture volume by D26–D27"
tv "D28 volume digest unchanged" "$VOL0" "$(voldigest)"

echo "-- D29 v1.4/v1.5: a set refuses outside an LCP operation of the coordinator, before anything is created"
cnts() { printf '%s %s %s' "$(ls -d "$BK"/recovery-sets/b30-2* 2>/dev/null | wc -l | tr -d ' ')" "$(ls "$BK"/leadcapture-*.sql.gz | wc -l | tr -d ' ')" "$(ls "$LOGS" | wc -l | tr -d ' ')"; }
C0="$(cnts)"
for r in "none|bash -s" "read|/usr/local/sbin/vps-op lcp read -- bash -s"; do
  IFS='|' read -r rn rcmd <<<"$r"; nextsec; REMOTE="$rcmd" run_host b30_recovery_set 2026-11-26T12:00Z 2026-11-26T13:00Z
  tv "D29 set stream under '$rn': refused / exit / client calls / sets, dumps, logs unchanged / host temp dir" "REFUSED_not_coordinated 1 0 $C0 0" "$(val B30_RUNNER_RESULT) $RC $(wc -l < "$T/stub.log" | tr -d ' ') $(cnts) $(hosttmp)"
done
mkdir -p "$T/nocoord"; chmod 755 "$T/nocoord"; REMOTE="bash -s" REMOTE_PRE="$T/nocoord" run_host b30_recovery_set 2026-11-26T12:00Z 2026-11-26T13:00Z
tv "D29 set stream on a host without the coordinator: refused / exit / client calls / sets, dumps, logs unchanged" "REFUSED_no_coordinator 1 0 $C0" "$(val B30_RUNNER_RESULT) $RC $(wc -l < "$T/stub.log" | tr -d ' ') $(cnts)"
REMOTE="bash -s" run_host b30_recovery_check "" ""; tv "D29 check mode needs no coordinator (read-only): result / exit" "CHECK_OK 0" "$(val B30_RUNNER_RESULT) $RC"
ctl VPS_OP_DOUBLE_NOW=12:00; nextsec; REMOTE="/usr/local/sbin/vps-op lcp build -- bash -s" run_host b30_recovery_set 2026-11-26T12:00Z 2026-11-26T13:00Z; ctl
tv "D29 v1.5 a set stream under an LCP build operation also proves an LCP operation (verify lcp light): result / exit" "SET_VERIFIED 0" "$(val B30_RUNNER_RESULT) $RC"
echo "-- D30 v1.5: the coordinator journal — a set ran as an LCP light operation, a check as a read"
: > /run/lock/vps-op-test.journal; nextsec; run_host b30_recovery_set 2026-11-27T12:00Z 2026-11-27T13:00Z
tv "D30 set: result / journal start light / end rc=0 / no other start / no build" "SET_VERIFIED 1 1 1 0" "$(val B30_RUNNER_RESULT) $(journal | grep -c 'start project=lcp kind=light user=root cmd=bash ') $(journal | grep -c 'end project=lcp kind=light user=root cmd=bash rc=0') $(journal | grep -c ' start ') $(journal | grep -c 'kind=build')"
: > /run/lock/vps-op-test.journal; run_host b30_recovery_check "" ""
tv "D30 check: result / journal start read / no build" "CHECK_OK 1 0" "$(val B30_RUNNER_RESULT) $(journal | grep -c 'start project=lcp kind=read user=root cmd=bash') $(journal | grep -c 'kind=build')"
tv "D30 the journal holds no stream text and no path" 0 "$(journal | grep -cE 'B30_|MODE=|/opt|/tmp')"
echo "-- D31 v1.4/v1.5: the toolkit's set script refuses outside an LCP operation (manual use), creates nothing"
tk() { ( cd "$KIT" && env -i PATH="$STUB:$PATH" HOME="$HM" BACKUP_DIR="$BK" STATE_DIR="$ST" TMPDIR="$HT" DEPLOY_PATH="$APP" B31_STUB_LOG="$T/stub.log" B31_FAKE_VOLUME="$VOL" B31_FAKE_DUMP_SQL="$DUMP" B31_FP="$FP_PIN" B31_INV="$INV" B31_PRODUCT_SHA="$PRODUCT_SHA" KEEP=1000 "$@" ) > "$T/tk.out" 2>&1; }
C0="$(cnts)"; tk bash ./b30-backup-set.sh; TKRC=$?
tv "D31 plain run: exit 1, the coordinator message, sets / dumps / logs unchanged" "1 1 $C0" "$TKRC $(grep -c "ERROR: not inside an LCP operation of the host coordinator" "$T/tk.out") $(cnts)"
tk /usr/local/sbin/vps-op lcp read -- bash ./b30-backup-set.sh; TKRC=$?
tv "D31 under the read kind: exit 1, the coordinator message, nothing created" "1 1 $C0" "$TKRC $(grep -c "ERROR: not inside an LCP operation of the host coordinator" "$T/tk.out") $(cnts)"
tk env B30_CHECK_ONLY=1 bash ./b30-backup-set.sh; tv "D31 CHECK_ONLY needs no coordinator (creates nothing)" "0 $C0" "$? $(cnts)"
ctl VPS_OP_DOUBLE_NOW=12:00; nextsec; tk /usr/local/sbin/vps-op lcp build -- bash ./b30-backup-set.sh; TKRC=$?; ctl
tv "D31 v1.5 under an LCP build operation the proof holds too: a verified set" "0 1" "$TKRC $(grep -c 'RECOVERY SET VERIFIED: b30-' "$T/tk.out")"
nextsec; tk /usr/local/sbin/vps-op lcp light -- bash ./b30-backup-set.sh; TKRC=$?
tv "D31 the manual command of the README (vps-op lcp light -- bash b30-backup-set.sh): a verified set" "0 1" "$TKRC $(grep -c 'RECOVERY SET VERIFIED: b30-' "$T/tk.out")"
D31SET="$(ls -dt "$BK"/recovery-sets/b30-2* | head -1)"
printf '%s\n' "[b30-backup] 2026-11-30T12:00:00Z ERROR: not inside an LCP operation of the host coordinator — run it as: x" > "$T/c.log"
tv "D31 the bootstrap's classifier maps the coordinator message to the class coordination" coordination "$(classify_error "$T/c.log")"
echo "-- D32 v1.4/v1.5: the restore rehearsal's real run refuses outside an LCP operation before any docker call"
rr() { ( cd "$KIT" && env -i PATH="$STUB:$PATH" HOME="$HM" TMPDIR="$HT" DEPLOY_PATH="$APP" B31_STUB_LOG="$T/stub.log" "$@" ) > "$T/rr.out" 2>&1; }
: > "$T/stub.log"; rr bash ./b30-restore-rehearsal.sh "$D31SET"; RRRC=$?
tv "D32 plain run: exit 1, the coordinator message, no docker call" "1 1 0" "$RRRC $(grep -c "ERROR: not inside an LCP operation of the host coordinator" "$T/rr.out") $(wc -l < "$T/stub.log" | tr -d ' ')"
: > "$T/stub.log"; rr /usr/local/sbin/vps-op lcp read -- bash ./b30-restore-rehearsal.sh "$D31SET"; RRRC=$?
tv "D32 v1.5 under the read kind: exit 1, the coordinator message, no docker call" "1 1 0" "$RRRC $(grep -c "ERROR: not inside an LCP operation of the host coordinator" "$T/rr.out") $(wc -l < "$T/stub.log" | tr -d ' ')"
: > "$T/stub.log"; rr env B30_DRY_RUN=1 bash ./b30-restore-rehearsal.sh "$D31SET"
tv "D32 the dry run needs no coordinator: exit / plan printed / no docker call" "0 1 0" "$? $(grep -c 'DRY RUN — nothing executed' "$T/rr.out") $(wc -l < "$T/stub.log" | tr -d ' ')"
: > "$T/stub.log"; rr /usr/local/sbin/vps-op lcp light -- bash ./b30-restore-rehearsal.sh "$D31SET"
tv "D32 under an LCP light operation (the README command) the next check is reached (no key file given): exit / message / no docker call" "1 1 0" "$? $(grep -c "B30_KEY_ENV_FILE must name the owner's key env file" "$T/rr.out") $(wc -l < "$T/stub.log" | tr -d ' ')"
: > "$T/stub.log"; ctl VPS_OP_DOUBLE_NOW=12:00; rr /usr/local/sbin/vps-op lcp build -- bash ./b30-restore-rehearsal.sh "$D31SET"; RRRC=$?; ctl
tv "D32 v1.5 under an LCP build operation the proof holds too (next check reached): exit / message / no docker call" "1 1 0" "$RRRC $(grep -c "B30_KEY_ENV_FILE must name the owner's key env file" "$T/rr.out") $(wc -l < "$T/stub.log" | tr -d ' ')"
tv "D33 no mutation of the fixture volume by D29–D32" "$VOL0" "$(voldigest)"

echo "== E. registry / shared-id guard — the REAL workflow step under a recording gh stub (GET only; no network)"
RS="$T/registry.sh"
awk '/name: No other coordination run/{p=1} p&&/^        run: \|/{r=1;next} r&&/^      - name:/{exit} r{sub(/^          /,""); print}' "$W" > "$RS"
t "registry step extracted from the workflow (set -euo pipefail first line)" bash -c "head -1 '$RS' | grep -q 'set -euo pipefail' && grep -q 'SELF_ID=' '$RS'"
GHS="$T/ghstub"; mkdir -p "$GHS"
cat > "$GHS/gh" <<'EOS'
#!/bin/bash
# recording gh stub: `gh api --method GET <path>` -> fixture $GH_FIX/<path with / ? & = replaced by _>.json ; missing -> exit 1 (API failure)
printf '%s\n' "$*" >> "$GH_LOG"
[ "${1:-}" = api ] && [ "${2:-}" = --method ] && [ "${3:-}" = GET ] && [ -n "${4:-}" ] || exit 2
f="$GH_FIX/$(printf '%s' "$4" | tr '/?&=' '____').json"
[ -f "$f" ] || exit 1
cat "$f"
EOS
chmod 755 "$GHS/gh"
RUN_ID=987654321; REPO_T="owner/repo"; SELF=376505024; SELFP="$REGP"
REGS=( "338196147=.github/workflows/deploy-dev-vps.yml" "358860432=.github/workflows/b20-hosted-activation.yml" "373189055=.github/workflows/b25-hosted-inspection.yml" "348767584=.github/workflows/b14-hosted-activation.yml" "350570859=.github/workflows/b15-schema-activation.yml" "352288831=.github/workflows/b16-hosted-activation.yml" "353075182=.github/workflows/b17-hosted-activation.yml" "353427348=.github/workflows/b18-hosted-activation.yml" "354083606=.github/workflows/b20-hosted-inspection.yml" "365534673=.github/workflows/backup-health-alert.yml" "$SELF=$SELFP" )
fixfile() { printf '%s/%s.json' "$FIX" "$(printf '%s' "$1" | tr '/?&=' '____')"; }
runs_json() { local n="$1"; shift; local arr="" i; for i in "$@"; do arr="$arr{\"id\":$i},"; done; printf '{"total_count":%s,"workflow_runs":[%s]}' "$n" "${arr%,}"; }
reg_json() { # prints a registry listing from REGS, with the self entry replaced by "$1|$2" when given, plus extra "id|state|path" entries from $3..
  local wfs="" e id p st n=0 selfid="${1:-}" selfp="${2:-}"; [ $# -ge 2 ] && shift 2 || set --
  for e in "${REGS[@]}"; do id="${e%%=*}"; p="${e#*=}"; if [ "$id" = "$SELF" ] && [ -n "$selfid" ]; then [ "$selfid" = none ] && continue; id="$selfid"; p="$selfp"; fi; wfs="$wfs{\"id\":$id,\"state\":\"active\",\"path\":\"$p\",\"name\":\"n$id\"},"; n=$((n+1)); done
  for e in "$@"; do IFS='|' read -r id st p <<<"$e"; wfs="$wfs{\"id\":$id,\"state\":\"$st\",\"path\":\"$p\",\"name\":\"x\"},"; n=$((n+1)); done
  printf '{"total_count":%s,"workflows":[%s]}' "$n" "${wfs%,}"
}
mkfix() { # fresh fixture: every registered workflow active, no runs anywhere except THIS run in_progress under SELF
  FIX="$T/fix"; rm -rf "$FIX"; mkdir -p "$FIX"; local e id p st
  reg_json > "$(fixfile "repos/$REPO_T/actions/workflows?per_page=100")"
  for e in "${REGS[@]}"; do id="${e%%=*}"; p="${e#*=}"
    printf '{"id":%s,"state":"active","path":"%s"}' "$id" "$p" > "$(fixfile "repos/$REPO_T/actions/workflows/$id")"
    for st in queued in_progress waiting; do runs_json 0 > "$(fixfile "repos/$REPO_T/actions/workflows/$id/runs?status=$st&per_page=100")"; done
  done
  runs_json 1 "$RUN_ID" > "$(fixfile "repos/$REPO_T/actions/workflows/$SELF/runs?status=in_progress&per_page=100")"
}
set_runs() { local id="$1" st="$2"; shift 2; runs_json "$@" > "$(fixfile "repos/$REPO_T/actions/workflows/$id/runs?status=$st&per_page=100")"; }
set_registry() { printf '%s' "$1" > "$(fixfile "repos/$REPO_T/actions/workflows?per_page=100")"; }
run_reg() { : > "$T/gh.log"; ROUT="$(cd "$T" && env -i PATH="$GHS:/usr/bin:/bin" HOME="$T" GH_FIX="$FIX" GH_LOG="$T/gh.log" GH_TOKEN=x THIS_RUN="$RUN_ID" REPO="$REPO_T" B30_REGISTERED_WORKFLOW_ID="$SELF" B30_WORKFLOW_PATH="$SELFP" bash "$RS" 2>&1)"; RRC=$?; }
mkfix; run_reg
tv "E1 baseline: no conflicting run → step passes" 0 "$RRC"
t "E1 self recognised as the registered id at the registered path; own run excluded exactly once" bash -c "grep -q 'self=$SELF at $SELFP, own run excluded 1x' <<<\"\$1\"" _ "$ROUT"
t "E1 every stub call was a GET (no dispatch, no POST)" bash -c "[ -s '$T/gh.log' ] && [ \"\$(grep -vc '^api --method GET ' '$T/gh.log')\" = 0 ]"
tv "E1 self workflow resolved by id exactly once; registry listed once" "1 1" "$(grep -c "^api --method GET repos/$REPO_T/actions/workflows/$SELF\$" "$T/gh.log") $(grep -c "^api --method GET repos/$REPO_T/actions/workflows?per_page=100\$" "$T/gh.log")"
tv "E1 runs of all 11 registered workflows queried in the three states" "33" "$(grep -c '/runs?status=' "$T/gh.log")"
mkfix; set_runs "$SELF" queued 1 111; run_reg
tv "E2 another QUEUED run of the shared id (a Stage 2A / 2B dispatch) blocks" 1 "$RRC"; t "E2 reason names the shared path, 1 other run" bash -c "grep -q \"$SELFP has 1 other run(s) in state queued\" <<<\"\$1\"" _ "$ROUT"
mkfix; set_runs "$SELF" in_progress 2 "$RUN_ID" 222; run_reg
tv "E3 another IN-PROGRESS run of the shared id besides this one blocks (this run excluded, the other counted)" 1 "$RRC"; t "E3 exactly one other counted" bash -c "grep -q 'has 1 other run(s) in state in_progress' <<<\"\$1\"" _ "$ROUT"
mkfix; set_runs "$SELF" in_progress 1 "$RUN_ID"; set_runs "$SELF" queued 1 "$RUN_ID"; run_reg
tv "E4 this run listed under two states (inconsistent API) → fail closed, never excluded twice" 1 "$RRC"; t "E4 reason" bash -c "grep -q 'excluded 2 times' <<<\"\$1\"" _ "$ROUT"
mkfix; set_runs "$SELF" in_progress 2 "$RUN_ID" "$RUN_ID"; run_reg
tv "E5 this run id listed twice under one state → fail closed" 1 "$RRC"
mkfix; set_runs 338196147 in_progress 1 "$RUN_ID"; run_reg
tv "E6 this run id attributed to another workflow → fail closed" 1 "$RRC"; t "E6 reason" bash -c "grep -q 'attributed to a different workflow' <<<\"\$1\"" _ "$ROUT"
mkfix; set_runs "$SELF" waiting 1 333; run_reg
tv "E7 a WAITING run of the shared id (Stage 2A / 2B on its own ref) blocks" 1 "$RRC"
mkfix; set_runs 365534673 in_progress 1 444; run_reg
tv "E8 backup-health-alert IN PROGRESS blocks (its SSH probe must not overlap)" 1 "$RRC"; t "E8 reason" bash -c "grep -q 'backup-health-alert.yml has 1 other run(s) in state in_progress' <<<\"\$1\"" _ "$ROUT"
mkfix; set_runs 365534673 queued 1 445; run_reg
tv "E9 backup-health-alert QUEUED blocks" 1 "$RRC"
mkfix; set_runs 338196147 in_progress 1 555; run_reg
tv "E10 deploy-dev-vps in progress blocks" 1 "$RRC"
mkfix; set_runs 373189055 queued 1 556; run_reg
tv "E11 an allow-listed inspection workflow queued blocks" 1 "$RRC"
mkfix; set_registry "$(reg_json "" "" '999000111|active|.github/workflows/new-thing.yml')"; run_reg
tv "E12 unknown ACTIVE registered workflow → fail closed" 1 "$RRC"; t "E12 reason" bash -c "grep -q 'registered but not classified' <<<\"\$1\"" _ "$ROUT"
mkfix; set_registry "$(reg_json "" "" '999000112|disabled_manually|.github/workflows/old-thing.yml')"; run_reg
tv "E13 a DISABLED unknown workflow cannot run and is ignored (same rule as the Stage 2B guard)" 0 "$RRC"
mkfix; rm -f "$(fixfile "repos/$REPO_T/actions/workflows?per_page=100")"; run_reg
tv "E14 registry query fails (API error) → STOP" 1 "$RRC"; t "E14 reason" bash -c "grep -q 'GitHub API query failed' <<<\"\$1\"" _ "$ROUT"
mkfix; rm -f "$(fixfile "repos/$REPO_T/actions/workflows/365534673/runs?status=queued&per_page=100")"; run_reg
tv "E15 a runs query fails (API error) → STOP (never treated as idle)" 1 "$RRC"
mkfix; printf 'not json' > "$(fixfile "repos/$REPO_T/actions/workflows/$SELF/runs?status=queued&per_page=100")"; run_reg
tv "E16 invalid JSON from the API → STOP" 1 "$RRC"
mkfix; : > "$(fixfile "repos/$REPO_T/actions/workflows/$SELF")"; run_reg
tv "E17 empty API body → STOP" 1 "$RRC"
mkfix; set_registry "$(reg_json 111222333 "$SELFP")"; run_reg
tv "E18 the registered path resolving to a different id → fail closed" 1 "$RRC"; t "E18 reason" bash -c "grep -q 'do not agree' <<<\"\$1\"" _ "$ROUT"
mkfix; set_registry "$(reg_json "$SELF" .github/workflows/elsewhere.yml)"; run_reg
tv "E19 the registered id at a different path → fail closed" 1 "$RRC"
mkfix; set_registry "$(reg_json none "")"; run_reg
tv "E20 the recovery workflow absent from the registry (unregistered) → fail closed" 1 "$RRC"; t "E20 reason" bash -c "grep -q 'not active exactly once' <<<\"\$1\"" _ "$ROUT"
mkfix; set_registry "$(reg_json "" "" "$SELF|active|$SELFP")"; run_reg
tv "E21 the self entry duplicated in the registry → fail closed" 1 "$RRC"
mkfix; printf '{"id":%s,"state":"disabled_manually","path":"%s"}' "$SELF" "$SELFP" > "$(fixfile "repos/$REPO_T/actions/workflows/$SELF")"; run_reg
tv "E22 self resolved by id must be active → a disabled self fails closed" 1 "$RRC"
mkfix; set_registry "$(printf '{"total_count":12,"workflows":%s}' "$(jq -c '.workflows' "$(fixfile "repos/$REPO_T/actions/workflows?per_page=100")")")"; run_reg
tv "E23 registry total_count ≠ returned entries (pagination) → STOP" 1 "$RRC"
mkfix; set_runs "$SELF" in_progress 0; run_reg
tv "E24 own run not (yet) listed by the API → nothing excluded, still passes with 0 others" 0 "$RRC"; t "E24 excluded 0x" bash -c "grep -q 'own run excluded 0x' <<<\"\$1\"" _ "$ROUT"
mkfix; run_reg; t "E25 no self-dispatch and no Stage 2B mode in the extracted step" bash -c "! grep -qE 'dispatches|POST|stage2b|workflow run' '$RS'"

echo "== F. host-session step — the REAL workflow step under an ssh stub (no network, no host)"
HS="$T/hoststep.sh"
awk '/name: Recovery runner — host session/{p=1} p&&/^        run: \|/{r=1;next} r&&/^      - name:/{exit} r{sub(/^          /,""); print}' "$W" > "$HS"
f0_static() { head -1 "$HS" | grep -q 'set -euo pipefail' && [ "$(grep -cE '^[[:space:]]*ssh |(\|\||&&|;|\|) *ssh ' "$HS")" = 1 ] && grep -q '^ssh vps "$remote" < ' "$HS" && grep -q 'b30_filter_summary <' "$HS" && grep -q 'grep -qx "B30_RUNNER_RESULT=\$want"' "$HS"; }
t "F0 host step extracted: one ssh call, the filter, the exact result test" f0_static
tv "F0 the step has no loop, no retry, no second session and no GitHub call" 0 "$(grep -cE '(^|[ ;{(])(for|while|until) |(^|[ ;{(])gh |retry|sleep ' "$HS")"
SSHS="$T/sshstub"; mkdir -p "$SSHS"; : > "$T/ssh.mode"; : > "$T/ssh.env"
cat > "$SSHS/ssh" <<EOS
#!/bin/bash
# ssh stub: "ssh vps <remote>" runs the remote shell locally; the stream reaches it through a pipe, as under sshd.
# v1.4/v1.5: only the workflow's two coordinator commands (read / light) are accepted (the remote shell runs the command
# string). The coordinator is the contract test double, not simulated by this stub.
[ \$# = 2 ] && [ "\$1" = vps ] || exit 255
case "\$2" in "$WF_READ"|"$WF_SET") ;; *) exit 255;; esac
extra=(); mapfile -t extra < "$T/ssh.env"
case "\$(cat "$T/ssh.mode")" in
  no_result) cat >/dev/null; printf 'B30_MODE=b30_recovery_set\nB30_PRECONDITIONS=ok\nB30_SET_PHASE=pre-copy\n'; exit 0 ;;
  raw_line)  cat >/dev/null; printf 'B30_MODE=b30_recovery_set\n[b30-backup] ERROR: detail /opt/private/path\nB30_RUNNER_RESULT=SET_VERIFIED\n'; exit 0 ;;
  no_host)   cat >/dev/null; exit 255 ;;
esac
: > "$T/stub.log"
cat | env -i PATH="$STUB:$PATH" HOME="$HM" BACKUP_DIR="$BK" STATE_DIR="$ST" TMPDIR="$HT" B31_STUB_LOG="$T/stub.log" B31_FAKE_VOLUME="$VOL" B31_FAKE_DUMP_SQL="$DUMP" B31_FP="$FP_PIN" B31_INV="$INV" B31_PRODUCT_SHA="$PRODUCT_SHA" "\${extra[@]}" bash -c "\$2"
EOS
chmod 755 "$SSHS/ssh"
# run_step <mode> <start> <end> [confirm_recovery] → SOUT (everything the step prints, i.e. what the GitHub log would hold), SRC
# confirm_recovery defaults to the pre-copy string in set mode and to empty in check mode (as a dispatch gives them)
run_step() { rm -rf "$T/rt"; mkdir -p "$T/rt"; local rec
  if [ "$#" -ge 4 ]; then rec="$4"; elif [ "$1" = b30_recovery_set ]; then rec="$B30_REQ_RECOVERY"; else rec=""; fi
  SOUT="$(cd "$ROOT" && env -i PATH="$SSHS:$PATH" HOME="$T" RUNNER_TEMP="$T/rt" MODE="$1" IN_RECOVERY="$rec" IN_START="$2" IN_END="$3" VPS_DEPLOY_PATH="$APP" B30_PRODUCT_SHA="$PRODUCT_SHA" B30_SUMS_SHA256="$(pin B30_SUMS_SHA256)" bash "$HS" 2>&1)"; SRC=$?; }
sline() { printf '%s\n' "$SOUT" | grep -cx -- "$1"; }
run_step b30_recovery_check "" ""
tv "F1 check mode: step passes, result line printed" "0 1" "$SRC $(sline 'B30_RUNNER_RESULT=CHECK_OK')"
nextsec; run_step b30_recovery_set 2026-11-15T12:00Z 2026-11-15T13:00Z
tv "F2 set mode: step passes; SET_VERIFIED and VERIFIED marker printed; host temp dir removed" "0 1 1 0" "$SRC $(sline 'B30_RUNNER_RESULT=SET_VERIFIED') $(sline 'B30_SET_MARKER=VERIFIED') $(hosttmp)"
t "F2 the log of a passing set run holds allow-listed summary lines only" bash -c 'printf "%s\n" "$1" | b30_filter_summary >/dev/null' _ "$SOUT"
t "F2 nothing path-, e-mail-, key- or digest-shaped in that log" bash -c '! grep -qE "/|@|[0-9a-fA-F]{16,}" <(printf "%s\n" "$1" | grep -v "^B30_PRODUCT_COMMIT=")' _ "$SOUT"
tv "F2 one host session, one dump call" "1" "$(grep -c 'exec -T postgres sh -c exec pg_dump' "$T/stub.log")"
echo "B31_FAKE_DUMP_SQL=/nonexistent" > "$T/ssh.env"; nextsec; run_step b30_recovery_set 2026-11-16T12:00Z 2026-11-16T13:00Z
tv "F3 failing set: step FAILS (exit 1); the failure result and the host exit code are in the log" "1 1 1" "$SRC $(sline 'B30_RUNNER_RESULT=SET_INCOMPLETE') $(sline '::error::the host did not report B30_RUNNER_RESULT=SET_VERIFIED (ssh exit 2)')"
t "F3 incomplete set kept on the 'host'" test -n "$(incdir)"; dropinc; : > "$T/ssh.env"
echo no_result > "$T/ssh.mode"; run_step b30_recovery_set 2026-11-17T12:00Z 2026-11-17T13:00Z
tv "F4 a host session that ends with exit 0 and no result line is a FAILED step (never a pass)" "1 1" "$SRC $(sline '::error::the host did not report B30_RUNNER_RESULT=SET_VERIFIED (ssh exit 0)')"
echo raw_line > "$T/ssh.mode"; run_step b30_recovery_set 2026-11-17T12:00Z 2026-11-17T13:00Z
tv "F5 a host line outside the allow-list: step FAILS and prints nothing of the host output" "1 0 0" "$SRC $(printf '%s\n' "$SOUT" | grep -c 'private') $(sline 'B30_RUNNER_RESULT=SET_VERIFIED')"
echo no_host > "$T/ssh.mode"; run_step b30_recovery_check "" ""
tv "F6 no host session at all (ssh exit 255): step FAILS" "1" "$SRC"
: > "$T/ssh.mode"; run_step b30_recovery_copy "" ""; tv "F7 unknown mode refused before any session" "1 0" "$SRC $([ -e "$T/rt/b30-stream.sh" ] && echo 1 || echo 0)"
nextsec; run_step b30_recovery_set 2026-11-23T12:00Z 2026-11-23T13:00Z "$B30_REQ_RECOVERY_POST"
tv "F9 v1.3 post-copy confirmation: step passes; SET_VERIFIED, phase post-copy, expected 0 in the log" "0 1 1 1" "$SRC $(sline 'B30_RUNNER_RESULT=SET_VERIFIED') $(sline 'B30_SET_PHASE=post-copy') $(sline 'B30_EXPECTED_UNREGISTERED=0')"
tv "F9 the stream carried the phase as one %q assignment" "1" "$(grep -cx 'B30_SET_PHASE=post-copy' "$T/rt/b30-stream.sh" 2>/dev/null || echo 0)"
nextsec; run_step b30_recovery_set 2026-11-24T12:00Z 2026-11-24T13:00Z
tv "F10 pre-copy confirmation: phase pre-copy, expected 4 in the log; stream carries pre-copy" "0 1 1 1" "$SRC $(sline 'B30_SET_PHASE=pre-copy') $(sline 'B30_EXPECTED_UNREGISTERED=4') $(grep -cx 'B30_SET_PHASE=pre-copy' "$T/rt/b30-stream.sh")"
run_step b30_recovery_set 2026-11-25T12:00Z 2026-11-25T13:00Z "CREATE_B30_RECOVERY_SET"
tv "F11 a set dispatch with another recovery string: refused before any session (no stream written)" "1 0 1" "$SRC $([ -e "$T/rt/b30-stream.sh" ] && echo 1 || echo 0) $(sline '::error::recovery confirmation is neither of the two exact strings')"
run_step b30_recovery_check "" "" "$B30_REQ_RECOVERY"
tv "F12 check mode with a recovery confirmation: refused before any session" "1 0" "$SRC $([ -e "$T/rt/b30-stream.sh" ] && echo 1 || echo 0)"
run_step b30_recovery_check "" ""
tv "F13 check mode streams an empty phase and the summary is the check-mode summary" "0 1 1" "$SRC $(grep -cx "B30_SET_PHASE=''" "$T/rt/b30-stream.sh") $(sline 'B30_SET_PHASE=pre-copy')"
echo "-- F14–F19 v1.4/v1.5: the host coordinator's own exits reach the log as such; nothing ran on the host"
: > /run/lock/vps-op-test.journal; nextsec; run_step b30_recovery_set 2026-11-28T12:00Z 2026-11-28T13:00Z
tv "F14 set mode: step passes; the host session ran as an LCP light operation (no build)" "0 1 1 0" "$SRC $(sline 'B30_RUNNER_RESULT=SET_VERIFIED') $(journal | grep -c 'start project=lcp kind=light') $(journal | grep -c 'kind=build')"
: > /run/lock/vps-op-test.journal; run_step b30_recovery_check "" ""
tv "F14 check mode: step passes; the host session ran as a read" "0 1 1 0" "$SRC $(sline 'B30_RUNNER_RESULT=CHECK_OK') $(journal | grep -c 'start project=lcp kind=read') $(journal | grep -c 'kind=build')"
C0="$(cnts)"
( exec 7</run/lock/vps-lcp.lock; flock -x 7; sleep 30 ) & HOLD=$!; sleep 0.5
run_step b30_recovery_set 2026-11-29T12:00Z 2026-11-29T13:00Z
tv "F15 another LCP operation holds the lcp lock: step FAILS with the coordinator's 75; nothing ran (no result line; sets, dumps, logs unchanged)" "1 1 0 $C0" "$SRC $(printf '%s\n' "$SOUT" | grep -c '^::error::host coordinator busy (exit 75') $(printf '%s\n' "$SOUT" | grep -c '^B30_') $(cnts)"
run_step b30_recovery_check "" ""
tv "F15 a check is a read: never blocked by the held lcp lock" "0 1" "$SRC $(sline 'B30_RUNNER_RESULT=CHECK_OK')"
kill "$HOLD" 2>/dev/null; wait "$HOLD" 2>/dev/null
C0="$(cnts)"                                                                    # (the check just made wrote its own log)
ctl VPS_OP_DOUBLE_DISK_FREE_MB=1500; run_step b30_recovery_set 2026-11-29T12:00Z 2026-11-29T13:00Z
tv "F16 v1.5 less than 2 GB free disk: 75, nothing ran" "1 1 0 $C0" "$SRC $(printf '%s\n' "$SOUT" | grep -c '^::error::host coordinator busy (exit 75') $(printf '%s\n' "$SOUT" | grep -c '^B30_') $(cnts)"
: > /run/lock/vps-op-test.journal; ctl VPS_OP_DOUBLE_NOW=04:20; nextsec; run_step b30_recovery_set 2026-11-29T12:00Z 2026-11-29T13:00Z
tv "F16 v1.5 the protected period (04:15–05:15 UTC) holds back builds only: a light session runs (the runner's own window rules keep sets out of it)" "0 1 1" "$SRC $(sline 'B30_RUNNER_RESULT=SET_VERIFIED') $(journal | grep -c 'start project=lcp kind=light')"
C0="$(cnts)"
( exec 6>"$BK/.backup.lock"; flock 6; sleep 30 ) & HOLD=$!; sleep 0.5
ctl "VPS_OP_DOUBLE_BACKUP_LOCK=$BK/.backup.lock"; nextsec; run_step b30_recovery_set 2026-11-29T14:00Z 2026-11-29T15:00Z
tv "F17 v1.5 the LCP backup lock is held (nightly dump): no admission for a light session; the product's dump refuses, the set fails closed (backup_running), the step fails with the host exit" "1 1 1 1" "$SRC $(sline 'B30_RUNNER_RESULT=SET_INCOMPLETE') $(sline 'B30_FAILURE_CLASS=backup_running') $(sline '::error::the host did not report B30_RUNNER_RESULT=SET_VERIFIED (ssh exit 2)')"
kill "$HOLD" 2>/dev/null; wait "$HOLD" 2>/dev/null; dropinc; C0="$(cnts)"
ctl VPS_OP_DOUBLE_USER=nobody; run_step b30_recovery_set 2026-11-29T12:00Z 2026-11-29T13:00Z
tv "F18 an identity that may not coordinate lcp: 64, nothing ran" "1 1 $C0" "$SRC $(printf '%s\n' "$SOUT" | grep -c '^::error::host coordinator refused the session (exit 64') $(cnts)"
ctl; mv /run/lock/vps-lcp.lock "$T/vps-lcp.lock.aside"; run_step b30_recovery_set 2026-11-29T12:00Z 2026-11-29T13:00Z
tv "F19 a lock file missing: 70, nothing ran" "1 1 $C0" "$SRC $(printf '%s\n' "$SOUT" | grep -c '^::error::host coordinator lock files are missing (exit 70') $(cnts)"
mv "$T/vps-lcp.lock.aside" /run/lock/vps-lcp.lock; : > /run/lock/vps-op-test.controls
nextsec; run_step b30_recovery_set 2026-11-30T12:00Z 2026-11-30T13:00Z
tv "F19 control: after each of them the same set runs normally" "0 1" "$SRC $(sline 'B30_RUNNER_RESULT=SET_VERIFIED')"
tv "F8 fixture volume unchanged" "$VOL0" "$(voldigest)"

echo "== R. v1.5: the exact scope of the change against v1.3 ($V13); pin values normalised on both sides"
if git -C "$ROOT" cat-file -e "$V13^{commit}" 2>/dev/null; then
  # the pin values (product commit and its 12-character image tag, Stage 2B tooling, fingerprint, branch) are replaced by
  # names on both sides, so a later mechanical re-pin of this line (constants only) leaves every R test valid
  nrm() { sed -e "s/$1/@PRODUCT@/g" -e "s/${1:0:12}/@PRODUCT12@/g" -e "s/$2/@OPS@/g" -e "s/$3/@FP@/g" -e "s#$4#@BRANCH@#g"; }
  old() { git -C "$ROOT" show "$V13:$1" | nrm "$V13_PRODUCT" "$V13_OPS" "$V13_FP" "$V13_BRANCH"; }
  new() { nrm "$PRODUCT_SHA" "$OPS_SHA" "$FP_PIN" "${RUNNER_REF#refs/heads/}" < "$ROOT/$1"; }
  chg() { diff <(old "$1") <(new "$1") | grep -E '^[<>] '; }                    # changed lines only, < v1.3  > v1.4
  # code lines only (comments and blank lines left out), leading blanks normalised, sorted
  codechg() { chg "$1" | grep -vE '^[<>] *#|^[<>] *$' | sed -E 's/^([<>]) +([^ ])/\1 \2/' | LC_ALL=C sort; }
  want() { sed -E 's/^([<>]) +([^ ])/\1 \2/' "$1" | LC_ALL=C sort | sha256sum | cut -c1-16; }
  got() { codechg "$1" | sha256sum | cut -c1-16; }
  cat > "$T/r1.want" <<'WANT'
> readonly B30_VPS_OP="/usr/local/sbin/vps-op"   # v1.4: the host coordinator (vps-op v3); a fixed path, never from the environment
>   [ -x "$B30_VPS_OP" ] && "$B30_VPS_OP" verify lcp light </dev/null >/dev/null 2>&1 \
>     || fail "not inside an LCP operation of the host coordinator — run it as: /usr/local/sbin/vps-op lcp light -- bash b30-restore-rehearsal.sh <set> (nothing started)"
WANT
  tv "R1 restore rehearsal: changed code lines are exactly the coordinator constant and its check (real run only)" "$(want "$T/r1.want")" "$(got .github/recovery/toolkit/b30-restore-rehearsal.sh)"
  cat > "$T/r2.want" <<'WANT'
> readonly B30_VPS_OP="/usr/local/sbin/vps-op"   # v1.4: the host coordinator (vps-op v3); a fixed path, never from the environment
> [ -x "$B30_VPS_OP" ] && "$B30_VPS_OP" verify lcp light >/dev/null 2>&1 \
>   || fail "not inside an LCP operation of the host coordinator — run it as: /usr/local/sbin/vps-op lcp light -- bash b30-backup-set.sh (nothing created)"
WANT
  tv "R2 backup set: changed code lines are exactly the coordinator constant and its check before the set is created" "$(want "$T/r2.want")" "$(got .github/recovery/toolkit/b30-backup-set.sh)"
  r2_order() { local a b; a="$(grep -n '"\$B30_VPS_OP" verify lcp light' "$KIT/b30-backup-set.sh" | cut -d: -f1)"; b="$(grep -n '^SET="\$BACKUP_DIR/recovery-sets/b30-\$STAMP"$' "$KIT/b30-backup-set.sh" | cut -d: -f1)"
    c="$(grep -n '^if \[ "\${B30_CHECK_ONLY:-0}" = "1" \]; then' "$KIT/b30-backup-set.sh" | cut -d: -f1)"; [ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] && [ "$c" -lt "$a" ] && [ "$a" -lt "$b" ]; }
  t "R2 the check sits after the CHECK_ONLY / KEYID_ONLY exits and before the set directory" r2_order
  t "R3 read-back helper, key-id script and the docker stub byte-identical to v1.3" bash -c "cd '$ROOT' && git diff --quiet $V13 -- .github/recovery/toolkit/b30-readback.ts .github/recovery/toolkit/b30-keyid-owner.sh .github/recovery/test/stub/docker"
  tv "R4 pins of record in the scripts: product (both), Stage 2B tooling, fingerprint" "$PRODUCT_SHA $PRODUCT_SHA $OPS_SHA $FP_PIN" "$(sed -n 's/^readonly B30_PRODUCT_SHA="\(.*\)"$/\1/p' "$KIT/b30-backup-set.sh") $(sed -n 's/^readonly B30_PRODUCT_SHA="\(.*\)"$/\1/p' "$KIT/b30-restore-rehearsal.sh") $(sed -n 's/^readonly B30_OPS_SHA="\(.*\)"$/\1/p' "$KIT/b30-backup-set.sh") $(sed -n 's/^readonly B30_SCHEMA_FINGERPRINT="\(.*\)"$/\1/p' "$KIT/b30-backup-set.sh")"
  tv "R5 the migrate image tag both scripts derive from the pin" "cardscanner/migrate:b25-stage2b-${PRODUCT_SHA:0:12} cardscanner/migrate:b25-stage2b-${PRODUCT_SHA:0:12}" "$(for f in b30-backup-set.sh b30-restore-rehearsal.sh; do ( eval "$(grep -E '^readonly B30_PRODUCT_SHA=' "$KIT/$f")"; eval "$(grep -E '^readonly B30_IMAGE=' "$KIT/$f")"; printf '%s ' "$B30_IMAGE" ); done | sed 's/ $//')"
  tv "R6 the image label name is unchanged in both scripts" "2" "$(grep -cxF 'readonly B30_IMAGE_LABEL="b25.stage2b.commit"' "$KIT/b30-backup-set.sh" "$KIT/b30-restore-rehearsal.sh" | awk -F: '{s+=$2} END{print s}')"
  cat > "$T/r7.want" <<'WANT'
< B30_MIN_REMAINING_MIN=10        # the host session must start with at least this much window left
> B30_MIN_REMAINING_MIN=50        # the host session must start with at least this much window left (v1.4: was 10)
WANT
  tv "R7 runner library: the only changed code line is the minimum window left at dispatch (10 → 50 minutes)" "$(want "$T/r7.want")" "$(got .github/recovery/b30-runner-lib.sh)"
  cat > "$T/r10.want" <<'WANT'
> VPS_OP="/usr/local/sbin/vps-op"   # v1.4: the host coordinator; a fixed path (a streamed variable of this name is replaced)
> [ -x "$VPS_OP" ] || finish REFUSED_no_coordinator
> "$VPS_OP" verify lcp light </dev/null >/dev/null 2>&1 || finish REFUSED_not_coordinated
< *"set directory already exists"*) echo set_exists;;         *) echo other;;
> *"set directory already exists"*) echo set_exists;;         *"host coordinator"*) echo coordination;;
> *) echo other;;
WANT
  tv "R10 bootstrap: changed code lines are exactly the coordinator proof (set mode) and the class coordination" "$(want "$T/r10.want")" "$(got .github/recovery/b30-host-bootstrap.sh)"
  r10_order() { local a b c; a="$(grep -n 'EXP_UNREG=0;; \*) finish REFUSED_bad_set_phase;; esac$' "$REC/b30-host-bootstrap.sh" | cut -d: -f1)"; b="$(grep -n 'finish REFUSED_not_coordinated$' "$REC/b30-host-bootstrap.sh" | cut -d: -f1)"; c="$(grep -n '^else$' "$REC/b30-host-bootstrap.sh" | head -1 | cut -d: -f1)"
    [ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] && [ "$b" = "$((a + 2))" ] && [ "$c" = "$((b + 1))" ]; }
  t "R10 the proof is the last thing of the set-mode branch of the streamed-variable checks (before the payload, the log or anything else)" r10_order
  # the workflow: every step but the host session is unchanged; the host session step changes only by the coordinator
  t "R11 workflow: guard, inputs, secrets, registry, SSH-setup and cleanup steps byte-identical to v1.3's" python3 -c "
import yaml,subprocess,sys
a=yaml.safe_load(subprocess.run(['git','-C','$ROOT','show','$V13:.github/workflows/b25-stage1-inspection.yml'],capture_output=True,text=True,check=True).stdout)['jobs']['recovery']['steps']
b=yaml.safe_load(open('$W'))['jobs']['recovery']['steps']
assert len(a)==len(b)==8
for i in (0,1,2,3,4,5,7): assert a[i]==b[i], i
"
  step() { python3 -c "import yaml,sys; print(yaml.safe_load(sys.stdin)['jobs']['recovery']['steps'][6]['run'])"; }
  cat > "$T/r11.want" <<'WANT'
< ssh vps 'bash -s' < "$RUNNER_TEMP/b30-stream.sh" > "$RUNNER_TEMP/b30-summary.raw" 2>/dev/null || rc=$?
> remote='/usr/local/sbin/vps-op lcp read -- bash -s'
> [ "$MODE" = b30_recovery_check ] || remote='/usr/local/sbin/vps-op lcp light -- bash -s'
> ssh vps "$remote" < "$RUNNER_TEMP/b30-stream.sh" > "$RUNNER_TEMP/b30-summary.raw" 2>/dev/null || rc=$?
< grep -qx "B30_RUNNER_RESULT=$want" "$RUNNER_TEMP/b30-summary.txt" || { echo "::error::the host did not report B30_RUNNER_RESULT=$want (ssh exit $rc)"; exit 1; }
> if ! grep -qx "B30_RUNNER_RESULT=$want" "$RUNNER_TEMP/b30-summary.txt"; then
> case "$rc" in
> 75) echo "::error::host coordinator busy (exit 75: another LCP operation, host maintenance or less than 2 GB free disk) — nothing was run on the host; dispatch again in a later approved window";;
> 64) echo "::error::host coordinator refused the session (exit 64: identity, nesting or usage) — nothing was run; fix the invocation before any new dispatch";;
> 70) echo "::error::host coordinator lock files are missing (exit 70) — an infrastructure problem; nothing was run; stop";;
> *)  echo "::error::the host did not report B30_RUNNER_RESULT=$want (ssh exit $rc)";;
> esac
> exit 1
> fi
WANT
  r11_step() { diff <(git -C "$ROOT" show "$V13:.github/workflows/b25-stage1-inspection.yml" | step) <(step < "$W") | grep -E '^[<>] ' | grep -vE '^[<>] *#|^[<>] *$' | sed -E 's/^([<>]) +([^ ])/\1 \2/' | LC_ALL=C sort | sha256sum | cut -c1-16; }
  tv "R11 host-session step: changed code lines are exactly the two coordinator commands (read / light) and the report of its exits" "$(want "$T/r11.want")" "$(r11_step)"
  t "R12 merge structure: HEAD descends from v1.3, from the A3 correction and from the product pin" bash -c "cd '$ROOT' && git merge-base --is-ancestor $V13 HEAD && git merge-base --is-ancestor $A3FIX HEAD && git merge-base --is-ancestor $PRODUCT_SHA HEAD"
  t "R13 the branch differs from the product pin in exactly ALLOWED_FILES (the workflow's scope guard on this checkout)" bash -c "cd '$ROOT' && . '$REC/b30-runner-lib.sh' && b30_guard_scope $PRODUCT_SHA .github/recovery/ALLOWED_FILES | grep -q '^b30_scope=ok b30_changed_files=15\$'"
  tv "R14 ALLOWED_FILES: v1.3's list plus the coordinator test double, nothing else" "> .github/recovery/test/stub/vps-op" "$(diff <(old .github/recovery/ALLOWED_FILES | grep -v '^#') <(grep -v '^#' "$REC/ALLOWED_FILES") | grep -E '^[<>] ' | paste -sd'|' -)"
  tv "R15 the coordinator test double is byte-identical to the vps-op integration workstream's (sha256)" "9e1bd0576a500f55b924d1de9f727890b8dc91529e98a396a8c9199bee1dbed4" "$(sha256sum "$STUB/vps-op" | cut -c1-64)"
else echo "note - commit $V13 not available in this checkout: section R skipped"; fi

echo "== RESULT pass=$pass fail=$fail (stub suite; real Docker client / compose exec / PostgreSQL: b30-runner.integration.test.sh; hosted dispatch NOT verified)"
[ "$fail" = 0 ]
