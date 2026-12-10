#!/usr/bin/env bash
# Local verification for the Cloudflare port:
#   phase 1: `wrangler dev` on 8787 with MATCH_TIMEOUT_MS shrunk (6s)
#            and a test ADMIN_PHONE, running every suite;
#   phase 2: a second instance on 8789 with UNO_BOT_THINK_MS=60000 —
#            the inline-bot regression proves bots move without the
#            alarm path (production bots took 19–39s/move through it).
# Test state is wiped first: several suites (leaderboard, accounts)
# assert on a fresh world.
set -u
cd "$(dirname "$0")/.."

PORT="${PORT:-8787}"
export BASE_URL="http://127.0.0.1:${PORT}"
export WRANGLER_SEND_METRICS=false
export CI=true

# A stale `wrangler dev` on the same port would keep serving (and its
# state dir must not be wiped from under it) — stop it first. Killing
# the npx wrapper is NOT enough: the workerd child survives it, keeps
# the port bound, and then answers /health while its (just-deleted)
# SQLite files fail every DO request with SQLITE_CANTOPEN. So kill by
# LISTENING PORT and wait until the port is actually free.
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
kill_port 8789
rm -rf .wrangler/state ~/workspace/uno-adda-build/phase2-state

# The VAPID pair below is a THROWAWAY local-test keypair (not the
# production secret) — it exists so the notify-hub suite can watch
# real encrypted pushes land on a stub endpoint.
./node_modules/.bin/wrangler dev --port "${PORT}" --ip 127.0.0.1 \
  --var MATCH_TIMEOUT_MS:6000 --var ADMIN_PHONE:01711111111 --var TABLE_START_MS:2500 --var UNO_TEST_BACKDATE:1 --var UNO_DIVISION_MATCH_MS:8000 --var UNO_INVITE_TTL_MS:12000 \
  --var VAPID_PUBLIC_KEY:BEqfBJozV1GsxqzS0y2klz8Z3FnKxyJk2AdMmNIDe4hiSKpcif9vu9MYyFKda-1CSOr5nkgzBNjOhZ4Zghh5IM0 \
  --var 'VAPID_PRIVATE_KEY:{"kty":"EC","crv":"P-256","x":"Sp8EmjNXUazGrNLTLaSXPxncWcrHImTYB0yY0gN7iGI","y":"SKpcif9vu9MYyFKda-1CSOr5nkgzBNjOhZ4Zghh5IM0","d":"yN6jJe_ns2uZF0EeCDZUGnZcNywutA2HI1DdwDwhHsk"}' \
  > ~/workspace/uno-adda-build/wrangler1.log 2>&1 &
WPID=$!
trap 'kill ${WPID} 2>/dev/null; kill_port "${PORT}" 2>/dev/null; kill_port 8789 2>/dev/null' EXIT

up=0
for i in $(seq 1 60); do
  if curl -sf "${BASE_URL}/health" > /dev/null 2>&1; then up=1; break; fi
  sleep 1
done
if [ "${up}" != "1" ]; then
  echo "wrangler dev did not come up — log tail:"
  tail -20 ~/workspace/uno-adda-build/wrangler1.log
  exit 1
fi

fail=0
node test/push-crypto.js || fail=1
node test/cross-stack.js || fail=1
node test/no-challenge.js || fail=1  # v5.26.8 +4 challenge removal, 41 checks (engine + room + bots + stacking)
node test/smoke.js || fail=1
node test/voice-signal.js || fail=1
node test/engine-stress.js || fail=1
node test/two-winners.js || fail=1
node test/v3.js || fail=1
node test/accounts.js || fail=1
node test/friends-e2e.js || fail=1
node test/ready-mirror.js || fail=1
node test/matchmaking.js || fail=1
node test/snapshot-diet.js || fail=1
node test/admin.js || fail=1
node test/client-v3.js || fail=1
node test/phase1.js || fail=1
node test/phase2.js || fail=1
node test/phase3.js || fail=1
node test/phase4.js || fail=1
node test/phasefix.js || fail=1
node test/division.js || fail=1
node test/friendroom-fit.js || fail=1
node test/lobby-menu.js || fail=1
node test/table-around.js || fail=1
node test/game-fit.js || fail=1
node test/design-picks.js || fail=1
node test/features5.js || fail=1
node test/notify-hub.js || fail=1
node test/admin-app.js || fail=1
node test/stake-spec.js || fail=1
node test/economy.js || fail=1
# v5.22 hotfix (stake-rail-1): tier validation, defaults, XP, level
# refresh, wallet security, hardcore cap — all static / in-process.
node test/tier-validation.js || fail=1
node test/matchmaker-defaults.js || fail=1
node test/client-tier-default.js || fail=1
node test/xp-50k.js || fail=1
node test/level-refresh-holes.js || fail=1
node test/wallet-security.js || fail=1
node test/wallet-security-verify.js || fail=1
node test/security-null-gift.js || fail=1
node test/hardcore-maxtier.js || fail=1
node test/tier-pins.js || fail=1
node test/pill-hidden.js || fail=1
node test/hard-finish.js || fail=1
node test/recipe.js || fail=1
node test/admin-expand.js || fail=1
node test/admin-deduct.js || fail=1
node test/level-system.js || fail=1
node test/test-xp-cost-25.js || fail=1
node test/xp25-topup-grant.js || fail=1
node test/level-frames.js || fail=1
node test/test-frame-collision.js || fail=1
node test/shop.js || fail=1
node test/fx.js || fail=1
node test/fx-hooks.js || fail=1
node test/crash-memory.js || fail=1
node test/lag-regression-guard.js || fail=1  # v5.26.9 guard: shop-gone/FX-off/leak-guard/challenge-removal, 75 checks (no server)
node test/degrade-guard.js || fail=1  # v5.26.9 F8 batching + F10 auto-degrade, 87 checks (vm sandbox, no server)
node test/lobby-lagfix.js || fail=1  # v5.26.9 home/lobby overlay + blur + pollers, 31 checks
node test/shop-apply.js || fail=1
node test/shop-visibility.js || fail=1  # v5.26.7 shop-absent suite, 32 checks (7 static + 25 live)
node test/heartbeat-settlement.js || fail=1  # v5.26.3, 53 checks
node test/board-b-compact.js || fail=1  # v5.26.3 board B, 46 checks
node test/build5.js || fail=1  # v5.26.3, 37 checks
node test/resume-client.js || fail=1  # v5.26.6 resume client v2, 165 checks
node test/tombstone-cold-start.js || fail=1  # v5.26.6 cold-DO tombstone, 18 checks
# NOTE: test/resume.js is NOT wired here — it runs via test/run-resume.sh,
# which boots its own wrangler on 8793 and wipes .wrangler/state; running
# it inside this script would pull the state out from under the phase-1
# server. Run it separately: bash test/run-resume.sh  (expect 39 checks)
node test/test-gift-push-target.js src/accounts.js || fail=1
node test/test-admin-version.js || fail=1
node test/test-admin-deduct-form.js || fail=1
# v5.26.7 sunset board — NEW ring tests (tests-new/ + edge-cases +
# hook-preservation). All six are server-free (jsdom / in-process).
node test/ring-slots.js || fail=1
node test/ring-geometry.js || fail=1
node test/ring-render.js || fail=1
node test/hand-diff.js || fail=1  # v5.26.9 snapshot diffing, 386-line suite
node test/card-feedback.js || fail=1  # v5.26.9 card feedback (owner-approved demo), 56 checks (jsdom, no server)
node test/visual-wow.js || fail=1  # v5.26.10 visual wow (deal/flip/UNO/fan + compositor guards), jsdom, no server
node test/hand-fan.js || fail=1  # v5.26.10 hand fan stagger (vwFanStagger + cfOnMyDraw wiring), jsdom, no server
node test/sheru.js || fail=1  # v5.26.13 শেরু ভাই pet (stamps/wiring/assets/wealth tiers/lag guards), static+vm, no server
node test/sheru-server-static.js || fail=1  # v5.26.13 শেরু ভাই server wins, 12 static pins SW-S01–S12 (cap 51/me-first/safe-integer), no server
node test/sheru-server-unit.js || fail=1  # v5.26.13 শেরু ভাই server wins, 39 unit cases SW-A01–A16 + SW-E01–E23 (in-process DO stubs), no server
node test/hook-preservation.js || fail=1
node test/edge-cases.js || fail=1
node test/edge-cases-dom.js || fail=1
node test/leaderboard-economy.js || fail=1

# ------------------------------------------------------------ phase 2
kill ${WPID} 2>/dev/null; wait ${WPID} 2>/dev/null
kill_port "${PORT}"
PORT2=8789
kill_port "${PORT2}"
./node_modules/.bin/wrangler dev --port "${PORT2}" --ip 127.0.0.1 \
  --persist-to ~/workspace/uno-adda-build/phase2-state \
  --var UNO_BOT_THINK_MS:60000 \
  > ~/workspace/uno-adda-build/wrangler2.log 2>&1 &
WPID=$!
up=0
for i in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:${PORT2}/health" > /dev/null 2>&1; then up=1; break; fi
  sleep 1
done
if [ "${up}" != "1" ]; then
  echo "phase-2 wrangler dev did not come up — log tail:"
  tail -20 ~/workspace/uno-adda-build/wrangler2.log
  fail=1
else
  BASE_URL="http://127.0.0.1:${PORT2}" node test/inline-bots.js || fail=1
fi

if [ "${fail}" = "0" ]; then echo "LOCAL VERIFICATION: ALL SUITES PASSED"; else echo "LOCAL VERIFICATION: FAILURES (see above)"; fi
exit ${fail}
