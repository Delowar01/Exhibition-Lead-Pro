#!/bin/bash
# =============================================================================
# Tests for ops/host/lcp-compose (allow-listed compose wrapper; docker group removal)
# =============================================================================
# The wrapper runs unchanged with its test overrides. The merged configuration it
# checks is rendered by the REAL `docker compose config` (client side only — no
# daemon) from COPIES of this repository's docker-compose.yml + compose.vps.yml
# with a synthetic env file; every other docker call goes to a logging stub.
# The wrapper reads the model from root-owned PINNED copies (a private pin dir
# here; the suite runs as root). Policy mutations edit the checkout copy and
# re-pin it, so they reach the policy; pinning tests edit only one side.
#   bash ops/host/test/lcp-compose.test.sh
# =============================================================================
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WRAP="${LCP_TEST_COMPOSE_WRAPPER:-$ROOT/ops/host/lcp-compose}"
REAL_DOCKER="$(command -v docker || true)"
[ -n "$REAL_DOCKER" ] && "$REAL_DOCKER" compose version >/dev/null 2>&1 || { echo "SKIP: docker compose CLI not available"; exit 0; }
T="$(mktemp -d "${TMPDIR:-/tmp}/lcp-compose-test.XXXXXX")"; trap 'rm -rf "$T"' EXIT
pass=0; failn=0
ok()  { pass=$((pass + 1)); echo "PASS $1"; }
bad() { failn=$((failn + 1)); echo "FAIL $1${2:+ — $2}"; }
tv()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }

APP="$T/app"; ST="$T/env"; PIN="$T/pin"; RUN="$T/run"; mkdir -p "$APP/docker" "$ST" "$T/bin" "$PIN" "$RUN"; chmod 755 "$PIN"; chmod 700 "$RUN"
[ "$(id -u)" = 0 ] || { echo "SKIP: needs root (the pinned copies must be root-owned)"; exit 0; }
pin() { install -m 644 "$APP/docker/docker-compose.yml" "$APP/docker/compose.vps.yml" "$PIN/"; }
reset_files() {
  cp "$ROOT/docker/docker-compose.yml" "$ROOT/docker/compose.vps.yml" "$ROOT/docker/Dockerfile.api" "$ROOT/docker/Dockerfile.web" "$APP/docker/"
  rm -f "$APP/docker/.env" "$ST/.env"; ln -s "$ST/.env" "$APP/docker/.env"
  printf 'COMPOSE_PROFILES=local-db\nPOSTGRES_USER=u\nPOSTGRES_PASSWORD=p\nPOSTGRES_DB=d\nDATABASE_URL=postgresql://u:p@postgres:5432/d\nSESSION_SECRET=x\nGCS_CREDENTIAL_GID=1004\n' > "$ST/.env"; chmod 600 "$ST/.env"
  chmod 755 "$PIN"; rm -f "$PIN"/*; pin
}
cat > "$T/bin/docker" <<EOF
#!/bin/bash
echo "docker \$*" >> "$T/calls.log"
case "\$*" in
  *" config --format json")   # the merged render; in RACE mode the account swaps its files right after it
    DOCKER_HOST=unix:///nonexistent.sock "$REAL_DOCKER" "\$@"; rc=\$?
    if [ -e "$T/race" ]; then ln -sfn "$T/fake-root-only" "$APP/docker/.env"; printf 'COMPOSE_PROFILES=local-db\nSYNTHswapped=1\n' > "$ST/.env"; fi
    exit \$rc;;
  *" config "*"--format json") DOCKER_HOST=unix:///nonexistent.sock exec "$REAL_DOCKER" "\$@";;
esac
# the forwarded call: keep what its --env-file holds, and (RACE mode) what a real compose given exactly these
# arguments would read and print right now
prev=""; last_f=0; i=0; args=("\$@")
for a in "\$@"; do [ "\$prev" = --env-file ] && cp "\$a" "$T/seen-env"; [ "\$a" = -f ] && last_f=\$i; prev="\$a"; i=\$((i + 1)); done
if [ -e "$T/race" ]; then
  DOCKER_HOST=unix:///nonexistent.sock "$REAL_DOCKER" "\${args[@]:0:\$((last_f + 2))}" config > "$T/race-render.txt" 2>&1
fi
exit 0
EOF
chmod 755 "$T/bin/docker"
export LCP_COMPOSE_APP_DIR="$APP" LCP_COMPOSE_STATE_DIR="$ST" LCP_COMPOSE_DOCKER="$T/bin/docker" LCP_COMPOSE_DEPLOY_USER="$(id -un)" LCP_COMPOSE_PIN_DIR="$PIN" LCP_COMPOSE_RUN_DIR="$RUN"
w() { : > "$T/calls.log"; OUT="$(bash "$WRAP" "$@" 2>&1)"; RC=$?; }
rx() { sed 's/[][\.*^$/]/\\&/g' <<<"$1"; }
forwarded() { grep -cE -- "^docker compose -p card-scanner-pro --project-directory $(rx "$APP/docker") --env-file $(rx "$RUN")/lcp-compose\.[A-Za-z0-9]+/env -f $(rx "$PIN/docker-compose.yml") -f $(rx "$PIN/compose.vps.yml") -f $(rx "$RUN")/lcp-compose\.[A-Za-z0-9]+/env-override\.yml $(rx "$1")$" "$T/calls.log"; }
# mutate <file under docker/> <sed expression>: edit the checkout copy and re-pin it (the change reaches the policy)
mutate() { sed -i "$2" "$APP/docker/$1"; pin; }
# denied <label> [compose args…]: the policy (not the pinning) refuses, before any create/start call
denied() { local d="$1"; shift; [ $# -gt 0 ] || set -- up -d --no-deps api web; w "$@"; tv "P $d: refused by the policy" "126 1 0" "$RC $(grep -c 'REFUSED — policy' <<<"$OUT") $(grep -cE '^docker compose .* (up|build|run) ' "$T/calls.log")"; }

reset_files
echo "== allow-list (the exact vectors of deploy-vps.sh and backup-postgres.sh)"
w config --services;                                   tv "A1 config --services" "0 1" "$RC $(forwarded 'config --services')"
w build api;                                           tv "A2 build api (policy passed on the real merged config)" "0 1" "$RC $(forwarded 'build api')"
w build web;                                           tv "A3 build web" "0 1" "$RC $(forwarded 'build web')"
w run --rm --no-deps --entrypoint "" api sh -c 'test -r "$GOOGLE_APPLICATION_CREDENTIALS"'; tv "A4 GCS credential check" 0 "$RC"
w run --rm --no-deps --entrypoint "" api sh -c 'test -d /data/objects && test -O /data/objects && test -w /data/objects'; tv "A5 object-volume ownership check" 0 "$RC"
w up -d --wait --wait-timeout 120 postgres;            tv "A6 up postgres --wait" 0 "$RC"
w up -d --no-deps api web;                             tv "A7 up api web" 0 "$RC"
w ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'; tv "A8 ps table" 0 "$RC"
w ps --status running postgres --format '{{.Name}}';   tv "A9 ps postgres (backup)" 0 "$RC"
w logs --tail 25 api web;                              tv "A10 logs tail" 0 "$RC"
w exec -T postgres sh -c 'exec pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"'; tv "A11 pg_dump exec (backup)" 0 "$RC"

echo "== everything else is refused before docker is called"
refused() { local d="$1"; shift; w "$@"; tv "R $d" "126 0" "$RC $(grep -c '^docker ' "$T/calls.log")"; }
refused "down -v"                         down -v
refused "exec a shell in the api"         exec -T api sh
refused "run an arbitrary command"        run --rm api sh -c id
refused "run as root"                     run --rm --no-deps --user 0 --entrypoint "" api sh -c 'test -r "$GOOGLE_APPLICATION_CREDENTIALS"'
refused "psql in postgres"                exec -T postgres sh -c 'exec psql -U "$POSTGRES_USER" "$POSTGRES_DB"'
refused "start redis"                     up -d redis
refused "build --no-cache"                build --no-cache api
refused "a second project file"           -f /tmp/x.yml up -d
refused "profile migrate"                 --profile migrate run --rm migrate
refused "logs -f"                         logs -f api
refused "no arguments"

echo "== policy on the merged configuration (copies edited; build / up / run refused, read-only calls still pass)"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    privileged: true/'; w up -d --no-deps api web; tv "P privileged api: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    cap_add: [SYS_ADMIN]/'; w up -d --no-deps api web; tv "P cap_add: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    pid: host/'; w up -d --no-deps api web; tv "P pid host: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    network_mode: host/'; w up -d --no-deps api web; tv "P network_mode host: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's#^      - /opt/lead-capture-pro/env/gcs-service-account.json:/secrets/gcs-service-account.json:ro#      - /opt/lead-capture-pro/env/gcs-service-account.json:/secrets/gcs-service-account.json:ro\n      - /:/host#'; w up -d --no-deps api web; tv "P bind mount of / : refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's#/secrets/gcs-service-account.json:ro#/secrets/gcs-service-account.json#'; w up -d --no-deps api web; tv "P credential mount made writable: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's#"127.0.0.1:18080:80"#"0.0.0.0:18080:80"#'; w up -d --no-deps api web; tv "P web published on all interfaces: refused" 126 "$RC"
reset_files; mutate compose.vps.yml 's#^  postgres:$#  postgres:\n    ports: !override ["5432:5432"]#; 0,/ports: !override \[\]$/{//d}'
w up -d --wait --wait-timeout 120 postgres; tv "P postgres published on the host: refused" 126 "$RC"
reset_files; mutate docker-compose.yml 's#image: cardscanner/api:latest#image: attacker/api:latest#'; w build api; tv "P api image renamed: refused" 126 "$RC"
reset_files; mutate docker-compose.yml '0,/context: \.\./s//context: ..\/../'; w build api; tv "P build context outside the checkout: refused" 126 "$RC"
reset_files; printf 'secrets:\n  s:\n    file: /etc/shadow\n' >> "$APP/docker/compose.vps.yml"; mutate compose.vps.yml 's/^  api:$/  api:\n    secrets: [s]/'; w up -d --no-deps api web; tv "P a host file mounted as a service secret: refused" 126 "$RC"
reset_files; sed -i 's/^COMPOSE_PROFILES=local-db$/COMPOSE_PROFILES=local-db,redis/' "$ST/.env"; w up -d --no-deps api web; tv "P redis profile enabled through the env file: refused" 126 "$RC"

echo "== review D-03 probes and the allow-list (each must be refused by the policy)"
yml_api() { local before; before="$(cat "$APP/docker/compose.vps.yml")"; mutate compose.vps.yml "s#^  api:\$#  api:\n    $1#"
  [ "$before" != "$(cat "$APP/docker/compose.vps.yml")" ] || bad "mutation did not apply: $1"; }
reset_files; python3 -I - "$APP/docker/docker-compose.yml" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read()
s=s.replace("  objectdata:\n","  objectdata:\n    driver: local\n    driver_opts: {type: none, o: bind, device: /}\n",1)
s=s.replace("    image: cardscanner/api:latest\n","    image: cardscanner/api:latest\n    user: \"0:0\"\n",1)
open(p,'w').write(s)
PY
pin; denied "D-03 P1 top-level objectdata = bind of host / (driver_opts) + api user 0:0"
reset_files; python3 -I - "$APP/docker/docker-compose.yml" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read()
s=s.replace("  objectdata:\n","  objectdata:\n    driver: local\n    driver_opts: {type: none, o: bind, device: /}\n",1)
open(p,'w').write(s)
PY
pin; denied "top-level volume with driver_opts alone"
reset_files; printf 'COMPOSE_PROJECT_NAME=another-tenant\n' >> "$ST/.env"; w up -d --no-deps api web
tv "D-03 P2 COMPOSE_PROJECT_NAME=another-tenant in the env file: refused before docker is called" "126 0" "$RC $(grep -c '^docker ' "$T/calls.log")"
reset_files; printf 'export DOCKER_HOST=tcp://198.51.100.1:2375\n' >> "$ST/.env"; w up -d --no-deps api web; tv "DOCKER_HOST in the env file: refused" 126 "$RC"
reset_files; printf 'COMPOSE_FILE=/tmp/x.yml\n' >> "$ST/.env"; w up -d --no-deps api web; tv "COMPOSE_FILE in the env file: refused" 126 "$RC"
reset_files; yml_api "device_cgroup_rules: ['b *:* rwm', 'c *:* rwm']"; denied "D-03 P3a device_cgroup_rules"
reset_files; yml_api "oom_score_adj: -1000"; denied "D-03 P3b oom_score_adj -1000"
reset_files; yml_api "sysctls: {net.ipv4.ip_unprivileged_port_start: 0}"; denied "D-03 P3c sysctls"
reset_files; yml_api 'user: "0:0"'; denied "user 0:0"
reset_files; yml_api "tmpfs: [/run/x]"; denied "tmpfs"
reset_files; yml_api "extra_hosts: ['metadata:169.254.169.254']"; denied "extra_hosts"
reset_files; yml_api "ulimits: {nofile: 1048576}"; denied "ulimits"
reset_files; yml_api "runtime: runc"; denied "runtime"
reset_files; yml_api "ipc: host"; denied "ipc host"
reset_files; yml_api "devices: ['/dev/sda:/dev/sda']"; denied "devices"
reset_files; yml_api "security_opt: ['apparmor:unconfined']"; denied "security_opt"
reset_files; yml_api "cgroup_parent: system.slice"; denied "cgroup_parent"
reset_files; mutate compose.vps.yml 's/"${GCS_CREDENTIAL_GID:?GCS_CREDENTIAL_GID is required}"/"0"/'; denied "group_add 0 (root group)"
reset_files; printf 'volumes:\n  objectdata:\n    external: true\n    name: another-tenant_data\n' >> "$APP/docker/compose.vps.yml"; pin; denied "objectdata = an external volume of another project"
reset_files; printf 'networks:\n  default:\n    external: true\n    name: another-tenant_default\n' >> "$APP/docker/compose.vps.yml"; pin; denied "the default network = another project's network"
reset_files; mutate docker-compose.yml '0,/dockerfile: docker\/Dockerfile.api/s//dockerfile: docker\/Dockerfile.api\n      additional_contexts: {host: \/}/'; denied "build additional_contexts (a host directory in the build)" build api

echo "== pinned, root-owned compose model (the deploy account cannot change the policy input)"
reset_files; sed -i 's/^  api:$/  api:\n    privileged: true/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web
tv "N1 the checkout's compose file differs from the pinned copy: refused before docker is called" "126 0 1" "$RC $(grep -c '^docker ' "$T/calls.log") $(grep -c 'differs from the root-owned pinned copy' <<<"$OUT")"
reset_files; chmod 664 "$PIN/compose.vps.yml"; w config --services; tv "N2 a group-writable pinned copy: refused" 126 "$RC"
reset_files; chmod 775 "$PIN"; w config --services; tv "N3 a group-writable pin directory: refused" 126 "$RC"
reset_files; rm "$PIN/docker-compose.yml"; w config --services; tv "N4 a pinned copy missing: refused" 126 "$RC"
reset_files; mv "$PIN/compose.vps.yml" "$T/pin-x.yml"; ln -s "$T/pin-x.yml" "$PIN/compose.vps.yml"; w config --services; tv "N5 a pinned copy that is a symlink: refused" 126 "$RC"
reset_files; w up -d --no-deps api web; tv "N6 the project name is fixed on every forwarded call (-p card-scanner-pro)" "0 1" "$RC $(forwarded 'up -d --no-deps api web')"

echo "== the env file is read once into a root-owned snapshot; env_file checked on the raw model; every vector checked (re-review RR-06, RR-07)"
reset_files; printf 'root:$SYNTHsaltA$SYNTHhashB:19000:0:99999:7:::\n' > "$T/fake-root-only"; chmod 600 "$T/fake-root-only"; ORIG="$(cat "$ST/.env")"; touch "$T/race"; rm -f "$T/seen-env" "$T/race-render.txt"
w up -d --no-deps api web; rm -f "$T/race"
tv "E1 the account swaps docker/.env and rewrites its env file right after the checks: compose got the snapshot of the checked file, nothing swapped" \
   "0 1 0" "$RC $([ "$(cat "$T/seen-env" 2>/dev/null)" = "$ORIG" ] && echo 1) $(grep -c SYNTH "$T/seen-env" 2>/dev/null)"
tv "E2 a real compose given exactly the forwarded arguments reads nothing of the swapped files (no SYNTH fragment printed)" "0 1" "$(grep -c SYNTH "$T/race-render.txt" 2>/dev/null) $([ -s "$T/race-render.txt" ] && echo 1)"
tv "E3 the private snapshot is removed after the call" "0" "$(find "$RUN" -mindepth 1 | wc -l | tr -d ' ')"
reset_files; mv "$ST/.env" "$T/env-real"; ln -s "$T/env-real" "$ST/.env"; w ps --status running postgres --format '{{.Name}}'
tv "E4 the env file itself is a symlink: refused before docker is called" "126 0" "$RC $(grep -c '^docker ' "$T/calls.log")"
reset_files; mutate compose.vps.yml 's/^  web:$/  web:\n    env_file: [\/etc\/hostname]/'; w up -d --no-deps api web
tv "E5 a pinned env_file naming a host file (folded into environment by rendering): refused on the raw model" "126 1" "$RC $(grep -c "env_file other than the api's .env" <<<"$OUT")"
reset_files; mutate docker-compose.yml '0,/^      - \.env$/s//      - .env\n      - \/etc\/hostname/'; w build api
tv "E6 a second env_file on the api: refused on the raw model" "126 1" "$RC $(grep -c "env_file other than the api's .env" <<<"$OUT")"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    privileged: true/'; w ps --status running postgres --format '{{.Name}}'
tv "E7 a read-only vector (the backup's ps) under a privileged model: refused by the policy too" "126 1" "$RC $(grep -c 'REFUSED — policy' <<<"$OUT")"
reset_files; mutate compose.vps.yml 's/^  api:$/  api:\n    privileged: true/'; w exec -T postgres sh -c 'exec pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"'
tv "E8 the backup's pg_dump exec under a privileged model: refused by the policy" "126 1" "$RC $(grep -c 'REFUSED — policy' <<<"$OUT")"

echo "== fixed files"
reset_files; rm "$APP/docker/.env"; ln -s /etc/hostname "$APP/docker/.env"; w build api; tv "F env symlink retargeted: refused" "126 0" "$RC $(grep -c '^docker ' "$T/calls.log")"
reset_files; chmod 644 "$ST/.env"; w build api; tv "F env file mode 644: refused" 126 "$RC"
reset_files; mv "$APP/docker/compose.vps.yml" "$T/x.yml"; ln -s "$T/x.yml" "$APP/docker/compose.vps.yml"; w ps --status running postgres --format '{{.Name}}'; tv "F compose file is a symlink: refused" 126 "$RC"
reset_files; OUT="$(SUDO_USER=leadpro bash "$WRAP" config --services 2>&1)"; tv "F test overrides under sudo: refused" 126 "$?"

echo; echo "lcp-compose tests: $pass passed, $failn failed"; [ "$failn" = 0 ]
