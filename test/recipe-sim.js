'use strict';
/*
 * RECIPE evidence tool (owner condition, 2026-11-24): bot-vs-bot
 * headless engine games at 2 / 4 / 6 / 8 seats measuring how long a
 * round takes to FINISH. Run it in a pre-recipe tree (git worktree at
 * the hard-finish commit) and in the post-recipe tree and compare —
 * every simulated game must finish inside a generous cap.
 *
 * All seats use decideBotAction(..., 'hard') — the master brain after
 * the recipe, the old hard brain before it. UNO catches are simulated
 * (a rival notices a suspect with p=0.3 per action); the 5s window
 * expiry is a room clock and is not simulated (identical in both
 * trees, since the pre tree already carries hard-finish).
 *   SIM_GAMES=60 node test/recipe-sim.js
 */
import * as G from '../src/game.js';
import { decideBotAction } from '../src/room.js';

const GAMES = Number(process.env.SIM_GAMES || 60);
const CAP = 200000;

function playGame(n) {
  const seats = Array.from({ length: n }, (_, i) => 'p' + i);
  const s = G.createRound(seats, { stacking: true, allWild: false, decks: n >= 6 ? 2 : 1 });
  let actions = 0;
  while (s.phase !== 'finished' && actions < CAP) {
    const me = G.currentSeatId(s);
    if (s.phase === 'playing' && s.unoSuspect && s.unoSuspect !== me && Math.random() < 0.3) {
      G.applyCatchUno(s, me, s.unoSuspect);
      actions++;
      continue;
    }
    const a = decideBotAction(s, me, 'hard');
    let res = null;
    if (a.kind === 'firstColor') res = G.applyFirstColor(s, me, a.color);
    // v5.26.8: the +4 challenge rule is REMOVED — a bot must never
    // decide to challenge. If the brain still offers it, the engine
    // change is incomplete: fail loudly instead of playing on.
    else if (a.kind === 'challenge') throw new Error('v5.26.8: bot decided to challenge — the +4 challenge rule is removed');
    else if (a.kind === 'draw') {
      res = G.applyDraw(s, me);
      if (res.ok && s.drewCardId) {
        const a2 = decideBotAction(s, me, 'hard');
        if (a2.kind === 'play') { G.applyPlay(s, me, a2.cardId, { chosenColor: a2.chosenColor, callUno: a2.callUno }); actions++; }
        else { G.applyPass(s, me); actions++; }
      }
    } else res = G.applyPlay(s, me, a.cardId, { chosenColor: a.chosenColor, callUno: a.callUno });
    if (res && !res.ok) {
      if (s.drewCardId) G.applyPass(s, me);
      else G.applyDraw(s, me);
    }
    actions++;
  }
  return { finished: s.phase === 'finished', actions };
}

for (const n of [2, 4, 6, 8]) {
  let total = 0;
  let finished = 0;
  let max = 0;
  for (let i = 0; i < GAMES; i++) {
    const r = playGame(n);
    total += r.actions;
    if (r.finished) finished++;
    if (r.actions > max) max = r.actions;
  }
  console.log(`seats=${n} games=${GAMES} finished=${finished}/${GAMES} avgActions=${(total / GAMES).toFixed(1)} avgRounds=${(total / GAMES / n).toFixed(1)} maxActions=${max}`);
}
