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
assert.deepEqual(listeners.filter((address) => address.startsWith("00000000:")), ["00000000:0C1C"]);
const privateListeners = await Promise.all(listeners.filter((address) => address.startsWith("0100007F:")).map(async (address) => {
  const port = parseInt(address.split(":")[1], 16);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_000) });
    return response.status === 401 && (await response.json()).code === "native_session_proof_required";
  } catch {
    return false;
  }
}));
assert.equal(privateListeners.filter(Boolean).length, mode === "required" ? 1 : 0);
JS
}

verify_adjacent_runtime() {
  docker exec "$database" createdb -U rudder rudder_adjacent
  docker exec -d \
    -e PORT=3101 -e RUDDER_PUBLIC_URL=http://localhost:3101 \
    -e RUDDER_HOME=/tmp/rudder-adjacent -e RUDDER_INSTANCE_ID=adjacent \
    -e RUDDER_CONFIG=/tmp/rudder-adjacent/instances/adjacent/config.json \
    -e "DATABASE_URL=postgresql://rudder:rudder@$database:5432/rudder_adjacent" \
    -e RUDDER_RUST_PUBLIC_INGRESS_MODE=off "$standalone" sh -c \
    'exec node --import ./server/node_modules/tsx/dist/loader.mjs server/dist/index.js >/tmp/rudder-adjacent.log 2>&1'
  if ! docker exec -i "$standalone" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";

const deadline = Date.now() + 60_000;
let instance;
while (Date.now() < deadline) {
  try {
    const response = await fetch("http://127.0.0.1:3101/api/health", { signal: AbortSignal.timeout(1_000) });
    if (response.ok) {
      instance = (await response.json()).instanceId;
      break;
    }
  } catch { /* Wait for the runtime on the exact configured port. */ }
  await setTimeout(250);
}
assert.equal(instance, "adjacent");
const first = await fetch("http://127.0.0.1:3100/readyz", { signal: AbortSignal.timeout(2_000) });
assert.equal(first.status, 200);
assert.equal((await first.json()).ready, true);
JS
  then
    docker exec "$standalone" tail -40 /tmp/rudder-adjacent.log
    return 1
  fi
  printf 'Verified adjacent public Rust and Node ports\n'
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
  if [[ "$label" == external-default ]]; then
    verify_adjacent_runtime
  fi
  printf 'Verified standalone %s\n' "$label"
  docker rm -fv "$standalone" >/dev/null
}

verify_mode external-default required -e "DATABASE_URL=postgresql://rudder:rudder@$database:5432/rudder"
verify_mode embedded-default required
verify_mode explicit-off off -e "DATABASE_URL=postgresql://rudder:rudder@$database:5432/rudder" -e RUDDER_RUST_PUBLIC_INGRESS_MODE=off
