#!/usr/bin/env bash
# Issue #95 WP6 isolated acceptance stack.
# Ports: PG 55436, Inngest 8396, API 3201, Web 5291, mock provider 4597.
# Never touches owner ports 5174/3099/55432/8288 or their data/volumes.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${SECONDLOOP_ENV_FILE:-/Volumes/LogicExt/Git/SecondLoop/docker/.env}"
COMPOSE_FILE="$ROOT/.ux-audit/issue95-compose.yml"
RUN_DIR="/tmp/sl95-wp6"
mkdir -p "$RUN_DIR"

PG_PORT=55436
INNGEST_PORT=8396
API_PORT=3201
WEB_PORT=5291
MOCK_PORT=4597

# Signing secret = first non-SECONDLOOP_ key in docker/.env (same convention as scripts/dev-local.mjs).
SIGNING_KEY="$(grep -E '^SECONDLOOP_SIGNING_KEY=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
EVENT_KEY="$(grep -E '^SECONDLOOP_EVENT_KEY=' "$ENV_FILE" | head -1 | cut -d= -f2-)"

compose() {
  SIGNING_KEY="$SIGNING_KEY" EVENT_KEY="$EVENT_KEY" \
    docker compose -f "$COMPOSE_FILE" "$@"
}

port_open() {
  node -e "const n=require('net');const s=n.connect({port:Number(process.argv[1]),host:'127.0.0.1'});s.setTimeout(400);s.on('connect',()=>{s.destroy();process.exit(0)});s.on('timeout',()=>{s.destroy();process.exit(1)});s.on('error',()=>process.exit(1))" "$1"
}

wait_port() {
  local port="$1" label="$2"
  for _ in $(seq 1 120); do
    if port_open "$port"; then echo "  $label listening on $port"; return 0; fi
    sleep 0.5
  done
  echo "ERROR: $label did not start on $port" >&2
  return 1
}

start_containers() {
  compose up -d --wait
}

migrate() {
  DATABASE_URL="postgres://secondloop:secondloop@127.0.0.1:${PG_PORT}/secondloop" \
    pnpm --filter @secondloop/db migrate
}

start_mock() {
  if [ -f "$RUN_DIR/mock.pid" ] && kill -0 "$(cat "$RUN_DIR/mock.pid")" 2>/dev/null; then
    echo "  mock provider already running"; return 0
  fi
  nohup env PORT="$MOCK_PORT" node .ux-audit/issue95-mock-provider.mjs >"$RUN_DIR/mock.log" 2>&1 &
  echo $! >"$RUN_DIR/mock.pid"
  wait_port "$MOCK_PORT" "mock provider"
}

start_api() {
  if [ -f "$RUN_DIR/api.pid" ] && kill -0 "$(cat "$RUN_DIR/api.pid")" 2>/dev/null; then
    echo "  API already running"; return 0
  fi
  echo "  building selfhost-server bundle"
  pnpm --filter @secondloop/selfhost-server run bundle >/dev/null
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  export SECONDLOOP_DATABASE_URL="postgresql://secondloop:secondloop@127.0.0.1:${PG_PORT}/secondloop"
  export SECONDLOOP_INNGEST_BASE_URL="http://127.0.0.1:${INNGEST_PORT}"
  export SECONDLOOP_INNGEST_SERVE_URL="http://host.docker.internal:${API_PORT}/inngest"
  export SECONDLOOP_PUBLIC_BASE_URL="http://host.docker.internal:${API_PORT}"
  export SECONDLOOP_LLM_BASE_URL="http://127.0.0.1:${MOCK_PORT}/v1"
  export SECONDLOOP_LLM_API_KEY="ux-mock-api-key"
  export SECONDLOOP_LLM_MODEL="issue95-mock-chat"
  export SECONDLOOP_IMAGE_MODEL="issue95-mock-chat"
  export SECONDLOOP_PORT="$API_PORT"
  export SECONDLOOP_WEB_ROOT="$ROOT/apps/web-ui"
  export SECONDLOOP_SANDBOX_NETWORK="sl95-wp6_default"
  export SECONDLOOP_STORAGE_ROOT=".secondloop/wp6-storage"
  export SECONDLOOP_WORKDIR_ROOT=".secondloop/wp6-workdirs"
  nohup node apps/selfhost-server/dist/server.js >"$RUN_DIR/api.log" 2>&1 &
  echo $! >"$RUN_DIR/api.pid"
  wait_port "$API_PORT" "API"
}

start_web() {
  if [ -f "$RUN_DIR/web.pid" ] && kill -0 "$(cat "$RUN_DIR/web.pid")" 2>/dev/null; then
    echo "  web already running"; return 0
  fi
  nohup env \
    SECONDLOOP_DEV_API_ORIGIN="http://127.0.0.1:${API_PORT}" \
    SECONDLOOP_DEV_OPERATOR_TOKEN="$SIGNING_KEY" \
    pnpm --filter @secondloop/web-ui exec vite --port "$WEB_PORT" --strictPort --host 127.0.0.1 \
    >"$RUN_DIR/web.log" 2>&1 &
  echo $! >"$RUN_DIR/web.pid"
  wait_port "$WEB_PORT" "web"
}

case "${1:-start}" in
  start)
    start_containers
    migrate
    start_mock
    start_api
    start_web
    echo "stack ready: http://127.0.0.1:${WEB_PORT}  (API http://127.0.0.1:${API_PORT}, PG ${PG_PORT}, Inngest ${INNGEST_PORT}, mock ${MOCK_PORT})"
    ;;
  stop)
    for name in web api mock; do
      if [ -f "$RUN_DIR/$name.pid" ]; then
        kill "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null || true
        rm -f "$RUN_DIR/$name.pid"
      fi
    done
    compose down
    echo "stack stopped"
    ;;
  status)
    echo "containers:"; compose ps
    echo "processes:"; for name in web api mock; do
      if [ -f "$RUN_DIR/$name.pid" ] && kill -0 "$(cat "$RUN_DIR/$name.pid")" 2>/dev/null; then
        echo "  $name pid $(cat "$RUN_DIR/$name.pid")"
      else
        echo "  $name not running"
      fi
    done
    ;;
  migrate) migrate ;;
  *) echo "usage: $0 {start|stop|status|migrate}" >&2; exit 1 ;;
esac
