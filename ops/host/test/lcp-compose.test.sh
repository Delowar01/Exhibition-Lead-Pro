#!/bin/bash
# =============================================================================
# Tests for ops/host/lcp-compose (allow-listed compose wrapper; docker group removal)
# =============================================================================
# The wrapper runs unchanged with its test overrides. The merged configuration it
# checks is rendered by the REAL `docker compose config` (client side only — no
# daemon) from COPIES of this repository's docker-compose.yml + compose.vps.yml
# with a synthetic env file; every other docker call goes to a logging stub.
# Policy mutations edit the copies.   bash ops/host/test/lcp-compose.test.sh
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

APP="$T/app"; ST="$T/env"; mkdir -p "$APP/docker" "$ST" "$T/bin"
reset_files() {
  cp "$ROOT/docker/docker-compose.yml" "$ROOT/docker/compose.vps.yml" "$ROOT/docker/Dockerfile.api" "$ROOT/docker/Dockerfile.web" "$APP/docker/"
  rm -f "$APP/docker/.env"; ln -s "$ST/.env" "$APP/docker/.env"
  printf 'COMPOSE_PROFILES=local-db\nPOSTGRES_USER=u\nPOSTGRES_PASSWORD=p\nPOSTGRES_DB=d\nDATABASE_URL=postgresql://u:p@postgres:5432/d\nSESSION_SECRET=x\nGCS_CREDENTIAL_GID=1004\n' > "$ST/.env"; chmod 600 "$ST/.env"
}
cat > "$T/bin/docker" <<EOF
#!/bin/bash
echo "docker \$*" >> "$T/calls.log"
case "\$*" in *" config --format json") DOCKER_HOST=unix:///nonexistent.sock exec "$REAL_DOCKER" "\$@";; esac
exit 0
EOF
chmod 755 "$T/bin/docker"
export LCP_COMPOSE_APP_DIR="$APP" LCP_COMPOSE_STATE_DIR="$ST" LCP_COMPOSE_DOCKER="$T/bin/docker" LCP_COMPOSE_DEPLOY_USER="$(id -un)"
w() { : > "$T/calls.log"; OUT="$(bash "$WRAP" "$@" 2>&1)"; RC=$?; }
forwarded() { grep -c -- "^docker compose --project-directory $APP/docker -f $APP/docker/docker-compose.yml -f $APP/docker/compose.vps.yml $1" "$T/calls.log"; }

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
reset_files; sed -i 's/^  api:$/  api:\n    privileged: true/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P privileged api: refused" 126 "$RC"
reset_files; sed -i 's/^  api:$/  api:\n    cap_add: [SYS_ADMIN]/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P cap_add: refused" 126 "$RC"
reset_files; sed -i 's/^  api:$/  api:\n    pid: host/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P pid host: refused" 126 "$RC"
reset_files; sed -i 's/^  api:$/  api:\n    network_mode: host/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P network_mode host: refused" 126 "$RC"
reset_files; sed -i 's#^      - /opt/lead-capture-pro/env/gcs-service-account.json:/secrets/gcs-service-account.json:ro#      - /opt/lead-capture-pro/env/gcs-service-account.json:/secrets/gcs-service-account.json:ro\n      - /:/host#' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P bind mount of / : refused" 126 "$RC"
reset_files; sed -i 's#/secrets/gcs-service-account.json:ro#/secrets/gcs-service-account.json#' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P credential mount made writable: refused" 126 "$RC"
reset_files; sed -i 's#"127.0.0.1:18080:80"#"0.0.0.0:18080:80"#' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P web published on all interfaces: refused" 126 "$RC"
reset_files; sed -i 's#^  postgres:$#  postgres:\n    ports: !override ["5432:5432"]#; 0,/ports: !override \[\]$/{//d}' "$APP/docker/compose.vps.yml"
w up -d --wait --wait-timeout 120 postgres; tv "P postgres published on the host: refused" 126 "$RC"
reset_files; sed -i 's#image: cardscanner/api:latest#image: attacker/api:latest#' "$APP/docker/docker-compose.yml"; w build api; tv "P api image renamed: refused" 126 "$RC"
reset_files; sed -i '0,/context: \.\./s//context: ..\/../' "$APP/docker/docker-compose.yml"; w build api; tv "P build context outside the checkout: refused" 126 "$RC"
reset_files; printf 'secrets:\n  s:\n    file: /etc/shadow\n' >> "$APP/docker/compose.vps.yml"; sed -i 's/^  api:$/  api:\n    secrets: [s]/' "$APP/docker/compose.vps.yml"; w up -d --no-deps api web; tv "P a host file mounted as a service secret: refused" 126 "$RC"
reset_files; sed -i 's/^COMPOSE_PROFILES=local-db$/COMPOSE_PROFILES=local-db,redis/' "$ST/.env"; w up -d --no-deps api web; tv "P redis profile enabled through the env file: refused" 126 "$RC"

echo "== fixed files"
reset_files; rm "$APP/docker/.env"; ln -s /etc/hostname "$APP/docker/.env"; w build api; tv "F env symlink retargeted: refused" "126 0" "$RC $(grep -c '^docker ' "$T/calls.log")"
reset_files; chmod 644 "$ST/.env"; w build api; tv "F env file mode 644: refused" 126 "$RC"
reset_files; mv "$APP/docker/compose.vps.yml" "$T/x.yml"; ln -s "$T/x.yml" "$APP/docker/compose.vps.yml"; w ps --status running postgres --format '{{.Name}}'; tv "F compose file is a symlink: refused" 126 "$RC"
reset_files; OUT="$(SUDO_USER=leadpro bash "$WRAP" config --services 2>&1)"; tv "F test overrides under sudo: refused" 126 "$?"

echo; echo "lcp-compose tests: $pass passed, $failn failed"; [ "$failn" = 0 ]
