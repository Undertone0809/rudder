#!/usr/bin/env bash
set -euo pipefail

image=${1:?pass the source-built standalone image}
prefix="rudder-ingress-smoke-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
network="$prefix"
database="$prefix-db"
standalone="$prefix-app"
auth_secret='standalone-ingress-smoke-synthetic-auth-secret'

cleanup() {
  docker rm -fv "$standalone" "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker run -d --name "$database" --network "$network" \
  -e POSTGRES_DB=rudder -e POSTGRES_USER=rudder -e POSTGRES_PASSWORD=rudder \
  postgres:17-alpine >/dev/null
for attempt in {1..45}; do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U rudder -d rudder >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "$database" pg_isready -h 127.0.0.1 -U rudder -d rudder

assert_listeners() {
  local expected_mode=$1
  docker exec -i "$standalone" node --input-type=module - "$expected_mode" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const mode = process.argv[2];
const listeners = readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)
  .map((line) => line.trim().split(/\s+/))
  .filter((fields) => fields[3] === "0A")
  .map((fields) => fields[1]);
assert(listeners.includes("00000000:0C1C"), "expected public npm runtime on port 3100");
assert(!listeners.includes("00000000:0C1D"), "private Node must not bind all interfaces");
assert.equal(listeners.includes("0100007F:0C1D"), mode === "required");
if (mode === "required") {
  const direct = await fetch("http://127.0.0.1:3101/api/health?rudderPrivateReadiness=1");
  assert.equal(direct.status, 401);
}
JS
}

verify_mode() {
  local label=$1 expected_mode=$2
  shift 2
  docker run -d --name "$standalone" --network "$network" -p 127.0.0.1::3100 \
    -e RUDDER_PUBLIC_URL=http://localhost:3100 -e "BETTER_AUTH_SECRET=$auth_secret" \
    "$@" "$image" >/dev/null
  local endpoint
  endpoint="http://$(docker port "$standalone" 3100/tcp)"
  for attempt in {1..80}; do
    if curl -fsS --max-time 2 "$endpoint/api/health" >/dev/null 2>&1; then
      break
    fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$standalone") != true ]]; then
      break
    fi
    sleep 1
  done
  if ! curl -fsS --max-time 4 "$endpoint/api/health" | jq -e \
    '.status == "ok" and .deploymentMode == "authenticated" and .deploymentExposure == "private"' >/dev/null; then
    docker logs --tail 40 "$standalone"
    return 1
  fi
  test "$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' "$endpoint/api/orgs")" = 401
  test "$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' -H 'Host: outside.invalid' "$endpoint/api/health")" = 403
  if [[ "$expected_mode" == required ]]; then
    curl -fsS --max-time 4 "$endpoint/healthz" | jq -e \
      '.schema == "rudder.native.server.health.v1" and .component == "server-foundation"' >/dev/null
    curl -fsS --max-time 4 "$endpoint/readyz" | jq -e '.ready' >/dev/null
  else
    test "$(curl -sS --max-time 4 -o /dev/null -w '%{http_code}' "$endpoint/healthz")" = 401
  fi
  assert_listeners "$expected_mode"
  printf 'Verified standalone %s\n' "$label"
  docker rm -fv "$standalone" >/dev/null
}

verify_mode external-default required -e "DATABASE_URL=postgresql://rudder:rudder@$database:5432/rudder"
verify_mode embedded-default required
verify_mode explicit-off off -e "DATABASE_URL=postgresql://rudder:rudder@$database:5432/rudder" -e RUDDER_RUST_PUBLIC_INGRESS_MODE=off
