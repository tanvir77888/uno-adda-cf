#!/usr/bin/env bash
# v5.26.3 resume (P1) — standalone verification for test/resume.js ONLY.
# Starts its own wrangler on 8793 with SHORT grace windows (4s/4s/3s,
# 8s tombstone) so grace expiry is observable without waiting minutes.
# No concurrent full runs: run this alone (the integration agent runs
# the full solo suite once after merge).
set -u
cd "$(dirname "$0")/.."

PORT="${PORT:-8793}"
export BASE_URL="http://127.0.0.1:${PORT}"
export WRANGLER_SEND_METRICS=false
export CI=true

kill_port() {
  local p="$1" pid i
  pid=$(ss -ltnp 2>/dev/null | grep ":${p} " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
  [ -n "${pid}" ] && kill -9 "${pid}" 2>/dev/null
  for i in $(seq 1 20); do
    ss -ltn 2>/dev/null | grep -q ":${p} " || return 0
    sleep 0.5
  done
}
kill_port "${PORT}"
rm -rf .wrangler/state

./node_modules/.bin/wrangler dev --port "${PORT}" --ip 127.0.0.1 \
  --var MATCH_TIMEOUT_MS:6000 --var ADMIN_PHONE:01711111111 --var TABLE_START_MS:2500 --var UNO_TEST_BACKDATE:1 --var UNO_DIVISION_MATCH_MS:8000 --var UNO_INVITE_TTL_MS:12000 \
  --var UNO_GRACE_BOT_MS:4000 --var UNO_GRACE_LIVE_MS:4000 --var UNO_GRACE_WAITING_MS:3000 --var UNO_TOMBSTONE_MS:8000 \
  --var UNO_BOT_THINK_MS:60000 \
  > ~/workspace/uno-adda-build/resume-wrangler-8793.log 2>&1 &
WPID=$!
trap 'kill ${WPID} 2>/dev/null; kill_port "${PORT}" 2>/dev/null' EXIT

up=0
for i in $(seq 1 60); do
  if curl -sf "${BASE_URL}/health" > /dev/null 2>&1; then up=1; break; fi
  sleep 1
done
if [ "${up}" != "1" ]; then
  echo "wrangler dev did not come up — log tail:"
  tail -20 ~/workspace/uno-adda-build/resume-wrangler-8793.log
  exit 1
fi

node test/resume.js
