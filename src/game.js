'use strict';
/*
 * UNO Adda — game engine (pure state machine, no I/O).
 * Ported to Cloudflare Workers: identical logic to the Node version
 * (~/workspace/uno-adda-v2/game.js), only the module system changed
 * (CommonJS -> ESM named exports).
 * Clean-room implementation of standard UNO rules plus Tanvir's house rules:
 * stacking judged by the MOST RECENT draw card (pendingKind): a pending
 * +2 may be stacked with a +2 OR a Wild +4, but a pending +4 may be
 * stacked ONLY with another Wild +4 (a +2 never goes on a +4); the
 * pending total accumulates either way. UNO call + catch penalty,
 * 7 starting cards, optional All Wild mode. (v5.26.8: the Wild Draw
 * Four challenge rule is REMOVED — nobody may challenge a +4.)
 * The server drives this for both bot games and online rooms.
 *
 * HARD-FINISH rules (owner, 2026-11-24 — no points changes):
 *  1. No finishing on a power card: playing a POWER_CARD_KINDS card as
 *     your last card does NOT finish you; you automatically draw 2
 *     penalty cards and the round continues.
 *  2. UNO must be called within UNO_CALL_WINDOW_MS: landing on exactly
 *     1 card without calling UNO opens a call window
 *     (state.unoDeadlineSeat). The room drives the clock and calls
 *     applyUnoPenalty when it expires (+2 cards). Playing your last
 *     card while your window is still open is a blocked finish too —
 *     one +2 total even if the card was also a power card.
 *  3. FIRST-PLAY rule (owner, 2026-11-24 22:03): the first card
 *     played in ANY round must not be a power card; opening with one
 *     costs the opener 2 penalty cards (a tax, never a block). If
 *     the opening play is also a blocked finish, rule 1's single +2
 *     is the only penalty. Applies in every mode, Go Wild included:
 *     allWild changes only matching — number-kind cards still exist
 *     and open safely.
 * UNIFIED BOUNDARY RULE (owner clarification, 2026-11-24 22:08 —
 * governs rules 1 AND 3, superseding v5.13's "the effect still
 * resolves" behaviour): a power card played at a boundary (first
 * play of the round, or a player's last card) lands on the pile and
 * a Wild's chosen colour stands, but its effect on the next player
 * does NOT trigger — no pending +2/+4, Skip
 * skips nobody, Reverse does not flip direction. Play passes to the
 * next player in the current direction, who plays a normal matching
 * card. (A pending stack the boundary player was FACING is left
 * exactly as it was — the card adds nothing to it.)
 */

const COLORS = ['red', 'yellow', 'green', 'blue'];
// HARD-FINISH rule 1: every non-number card is a "power card" — it can
// be played as a last card, but it never finishes the round. Keep the
// set in this ONE constant so it can be tweaked in one place.
const POWER_CARD_KINDS = ['draw2', 'wild4', 'wild', 'skip', 'reverse'];
// HARD-FINISH rule 2: how long a player who reached 1 card without
// calling UNO has to call it before the automatic +2 lands. The room
// may shrink it via the UNO_CALL_WINDOW_MS env var in tests.
const UNO_CALL_WINDOW_MS = 5000;
function isPowerCard(card) { return !!card && POWER_CARD_KINDS.includes(card.kind); }
let cardSeq = 0;

function buildDeck() {
  const deck = [];
  const add = (color, kind, value) => deck.push({ id: 'c' + (++cardSeq), color, kind, value });
  for (const color of COLORS) {
    add(color, 'number', 0);
    for (let v = 1; v <= 9; v++) { add(color, 'number', v); add(color, 'number', v); }
    // RECIPE (owner, 2026-11-24): ONE extra set of action cards per
    // colour — +2 / Skip / Reverse now come 3 per colour, not 2
    // (+12 action cards per deck). Numbers unchanged.
    for (const kind of ['skip', 'reverse', 'draw2']) { add(color, kind, null); add(color, kind, null); add(color, kind, null); }
  }
  // RECIPE: plain Wilds 4 -> 2 per deck; Wild +4 stays 4.
  for (let i = 0; i < 2; i++) { add('wild', 'wild', null); }
  for (let i = 0; i < 4; i++) { add('wild', 'wild4', null); }
  return deck; // 118 cards
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function handValue(cards) {
  return cards.reduce((sum, c) => {
    if (c.kind === 'number') return sum + c.value;
    if (c.kind === 'wild' || c.kind === 'wild4') return sum + 50;
    return sum + 20; // skip / reverse / draw2
  }, 0);
}

/**
 * Create a round. seatIds: 2-12 ids in seat order.
 * rules: { stacking, allWild, decks } — v5.26.8: the +4 challenge
 * rule is removed; a legacy rules.challenge key is ignored.
 * Build 4: rules.decks === 2 builds the shoe from TWO decks (216
 * cards) for big tables; anything else is the classic single deck.
 * Card ids stay unique across both decks (module-level sequence).
 */
function createRound(seatIds, rules) {
  // RECIPE (owner, 2026-11-24): tables starting with 6+ players play
  // with TWO decks shuffled together; under 6, one deck. (Build 4's
  // rules.decks === 2 can still force the double shoe explicitly.)
  const twoDecks = (rules && rules.decks === 2) || seatIds.length >= 6;
  const deck = twoDecks
    ? shuffle(buildDeck().concat(buildDeck()))
    : shuffle(buildDeck());
  const hands = {};
  for (const id of seatIds) hands[id] = [];
  // RECIPE: starting hand is 10 cards in every mode (was 7).
  for (let n = 0; n < 10; n++) for (const id of seatIds) hands[id].push(deck.pop());

  const state = {
    seats: seatIds.slice(),
    rules,
    deck,
    discard: [],
    hands,
    currentColor: null,
    direction: 1,
    turnIdx: 0,
    pendingDraw: 0,
    pendingKind: null,      // 'draw2' | 'wild4'
    lastWild4: null,        // { seatId, bluff } — DORMANT (v5.26.8): the +4 challenge rule is removed; no outcome reads this
    drewCardId: null,       // card drawn this turn; may be played or passed
    unoSuspect: null,       // seatId at 1 card who did not call UNO
    unoDeadlineSeat: null,  // HARD-FINISH: seatId whose 5s UNO-call window is open
    phase: 'playing',       // 'playing' | 'firstColor' | 'finished'
    winnerSeatId: null,
    // Two-winners rule (owner, 2026-11-23): rounds that START with 5+
    // seats (rules.twoWinners, latched by the room at round start) do
    // not end at the first empty hand. finishOrder records seat ids in
    // finishing order: [0] is rank 1 (== winnerSeatId at round end),
    // [1] is rank 2. Finished seats are skipped by turn rotation.
    finishOrder: [],
    twoWinners: !!(rules && rules.twoWinners),
    // FIRST-PLAY rule (owner, 2026-11-24 22:03): the first card
    // PLAYED in a round must not be a power card — opening with one
    // lands it on the pile with its next-player effect suppressed
    // (UNIFIED BOUNDARY RULE) and the opener draws 2 penalty cards.
    // Flips true on the first successful play of the round.
    firstPlayDone: false,
    // RECIPE master-bot memory: what each seat has played (by colour)
    // and which colours each seat failed to answer (drew / passed
    // against them). Plain serializable data — the room persists the
    // whole state. The discard pile itself is the shared memory of
    // every card already seen.
    memory: { played: {}, starved: {} },
    events: [],
  };

  // Flip the first card, applying official setup handling.
  for (;;) {
    const top = deck.pop();
    state.discard.push(top);
    if (top.kind === 'wild4') { // goes back into the deck, flip again
      state.discard.pop();
      deck.push(top);
      shuffle(deck);
      continue;
    }
    if (top.kind === 'wild') {
      state.phase = 'firstColor'; // seat 0 picks the starting color
      state.currentColor = null;
      break;
    }
    state.currentColor = top.color;
    if (top.kind === 'skip') {
      state.turnIdx = 1 % seatIds.length; // first player loses a turn
      state.events.push({ type: 'first_skip' });
    } else if (top.kind === 'reverse') {
      state.direction = -1;
      state.turnIdx = seatIds.length - 1; // play goes the other way
      state.events.push({ type: 'first_reverse' });
    } else if (top.kind === 'draw2') {
      drawCards(state, seatIds[0], 2);
      state.turnIdx = 1 % seatIds.length;
      state.events.push({ type: 'first_draw2', seatId: seatIds[0] });
    }
    break;
  }
  return state;
}

function topCard(state) { return state.discard[state.discard.length - 1]; }
function currentSeatId(state) { return state.seats[state.turnIdx]; }

function drawCards(state, seatId, n) {
  const drawn = [];
  for (let i = 0; i < n; i++) {
    if (state.deck.length === 0) reshuffle(state);
    if (state.deck.length === 0) break;
    const card = state.deck.pop();
    state.hands[seatId].push(card);
    drawn.push(card);
  }
  return drawn;
}

function reshuffle(state) {
  if (state.discard.length <= 1) return;
  const top = state.discard.pop();
  state.deck = shuffle(state.discard);
  state.discard = [top];
}

function canPlayOn(state, card) {
  if (state.rules.allWild) return true;
  const top = topCard(state);
  if (card.color === 'wild') return true;
  if (card.color === state.currentColor) return true;
  if (card.kind === 'number' && top.kind === 'number' && card.value === top.value) return true;
  if (card.kind !== 'number' && card.kind === top.kind) return true; // symbol match
  return false;
}

function legalPlays(state, seatId) {
  if (state.phase !== 'playing' || currentSeatId(state) !== seatId) return [];
  if (state.finishOrder.includes(seatId)) return []; // finished seats sit out
  const hand = state.hands[seatId];
  if (state.drewCardId) {
    const drawn = hand.find(c => c.id === state.drewCardId);
    return drawn && canPlayOn(state, drawn) ? [drawn] : [];
  }
  if (state.pendingDraw > 0) {
    if (!state.rules.stacking) return [];
    // Stacking matrix (house rule, judged by the latest draw card):
    // pending +2 -> +2 or +4 stacks; pending +4 -> +4 only.
    return hand.filter(c => state.pendingKind === 'draw2'
      ? (c.kind === 'draw2' || c.kind === 'wild4')
      : c.kind === 'wild4');
  }
  return hand.filter(c => canPlayOn(state, c));
}

// Steps are counted over ACTIVE seats only: a seat in finishOrder
// (two-winners rounds) is out of the rotation. With nobody finished
// this is exactly the classic rotation.
function advance(state, steps) {
  const n = state.seats.length;
  let idx = state.turnIdx;
  let remaining = steps;
  while (remaining > 0) {
    idx = ((idx + state.direction) % n + n) % n;
    if (!state.finishOrder.includes(state.seats[idx])) remaining--;
  }
  state.turnIdx = idx;
  state.drewCardId = null;
}

// Called whenever a turn fully ends: an UNO suspect who survived the next
// player's completed turn is no longer catchable.
function closeUnoWindow(state, actorSeatId) {
  if (state.unoSuspect && state.unoSuspect !== actorSeatId) state.unoSuspect = null;
}

function finishRound(state, winnerSeatId, events) {
  state.phase = 'finished';
  state.unoDeadlineSeat = null; // HARD-FINISH: all UNO timers cancel at round end
  state.winnerSeatId = winnerSeatId;
  if (!state.finishOrder.length) state.finishOrder = [winnerSeatId];
  const breakdown = {};
  for (const id of state.seats) breakdown[id] = handValue(state.hands[id]);
  events.push({ type: 'round_end', winnerSeatId, breakdown, finishOrder: state.finishOrder.slice() });
  return { ok: true, events };
}

// The classic last-card +2/+4: the next player still draws before
// scoring. In two-winners rounds the victim is the next ACTIVE seat,
// and a player who already finished never draws again.
function applyFinalDraw(state, card, events) {
  if (card.kind !== 'draw2' && card.kind !== 'wild4') return;
  const victim = peekSeat(state, 1);
  if (state.finishOrder.includes(victim)) return;
  const n = card.kind === 'draw2' ? 2 : 4;
  drawCards(state, victim, n);
  events.push({ type: 'final_draw', seatId: victim, count: n });
}

function applyFirstColor(state, seatId, color) {
  if (state.phase !== 'firstColor') return err('No color choice is pending');
  if (seatId !== state.seats[0]) return err('Only the first player picks the starting color');
  if (!COLORS.includes(color)) return err('Pick a valid color');
  state.currentColor = color;
  state.phase = 'playing';
  state.turnIdx = 0;
  return { ok: true, events: [{ type: 'color_chosen', color, seatId }] };
}

function applyPlay(state, seatId, cardId, opts = {}) {
  const events = [];
  if (state.phase === 'firstColor') return err('Pick the starting color first');
  if (state.phase !== 'playing') return err('The round is over');
  if (currentSeatId(state) !== seatId) return err('Not your turn');
  const hand = state.hands[seatId];
  const idx = hand.findIndex(c => c.id === cardId);
  if (idx < 0) return err('That card is not in your hand');
  const card = hand[idx];

  if (state.drewCardId && cardId !== state.drewCardId)
    return err('You can only play the card you just drew, or pass');

  if ((card.kind === 'wild' || card.kind === 'wild4') && !COLORS.includes(opts.chosenColor))
    return err('Pick a color for the Wild card');

  const stackingPlay = state.pendingDraw > 0;
  if (stackingPlay) {
    // Same matrix as legalPlays: on a +2-led pending a +2 or +4 stacks;
    // on a +4-led pending ONLY a +4 stacks.
    const stackable = state.pendingKind === 'draw2'
      ? (card.kind === 'draw2' || card.kind === 'wild4')
      : card.kind === 'wild4';
    if (!state.rules.stacking || !stackable)
      return err(state.pendingKind === 'draw2'
        ? 'You must stack a +2 or +4 or take the cards'
        : 'You must stack a +4 or take the cards');
  } else if (!canPlayOn(state, card)) {
    return err('That card does not match the color, number or symbol');
  }

  const colorBefore = state.currentColor;
  hand.splice(idx, 1);
  state.discard.push(card);
  state.drewCardId = null;
  events.push({ type: 'played', seatId, card });
  // FIRST-PLAY rule: if this is the round's opening play, remember
  // whether it was a power card — the +2 tax lands at the bottom of
  // this function, beside the finish block.
  const firstPlayPower = !state.firstPlayDone && isPowerCard(card);
  state.firstPlayDone = true;
  // UNIFIED BOUNDARY RULE (owner, 2026-11-24 22:08): a power card at
  // either boundary — the round's opening play, or this player's
  // last card — has its next-player effect suppressed in the switch
  // below: it lands on the pile (a Wild's colour stands) and play
  // passes on, nothing more.
  const boundaryPower = firstPlayPower || (hand.length === 0 && isPowerCard(card));
  // RECIPE memory: this seat demonstrably held (and used) this colour;
  // it is no longer a colour they are starved of.
  if (state.memory && card.color !== 'wild') {
    const p = state.memory.played[seatId] || (state.memory.played[seatId] = {});
    p[card.color] = (p[card.color] || 0) + 1;
    const st = state.memory.starved[seatId];
    if (Array.isArray(st)) {
      const at = st.indexOf(card.color);
      if (at >= 0) st.splice(at, 1);
    }
  }

  // UNO declaration check (before effects, while hand size is final).
  if (hand.length === 1) {
    if (opts.callUno) {
      state.unoSuspect = null;
      if (state.unoDeadlineSeat === seatId) state.unoDeadlineSeat = null;
      events.push({ type: 'uno_called', seatId });
    } else {
      state.unoSuspect = seatId;
      state.unoDeadlineSeat = seatId; // HARD-FINISH rule 2: the 5s window opens
      events.push({ type: 'uno_suspect', seatId });
    }
  } else if (hand.length > 1) {
    state.unoSuspect = null;
  } else if (hand.length === 0 && opts.callUno && state.unoDeadlineSeat === seatId) {
    // Declaring UNO on the finishing play itself still counts as called.
    state.unoDeadlineSeat = null;
  }

  // Round won? HARD-FINISH blocks the finish on a power card or with
  // the UNO window still open: a power card's next-player effect is
  // suppressed by the boundary rule in the switch below, and the
  // player draws 2 penalty cards (one +2 total, never stacked) while
  // the round continues.
  let finishBlock = null;
  if (hand.length === 0) {
    const powerFinish = isPowerCard(card);
    const unoBlocked = state.unoDeadlineSeat === seatId;
    if (powerFinish || unoBlocked) {
      finishBlock = { power: powerFinish, unoUncalled: unoBlocked };
    } else if (state.twoWinners && !state.finishOrder.includes(seatId)) {
      // Two-winners round (started with 5+ seats): an empty hand
      // earns a rank, not the round — play continues until a SECOND
      // player finishes.
      state.finishOrder.push(seatId);
      if (state.unoSuspect === seatId) state.unoSuspect = null;
      events.push({ type: 'player_finished', seatId, rank: state.finishOrder.length });
      if (state.finishOrder.length >= 2) {
        applyFinalDraw(state, card, events);
        return finishRound(state, state.finishOrder[0], events);
      }
      const active = state.seats.filter((id) => !state.finishOrder.includes(id));
      if (active.length <= 1) {
        // Only one non-finished player remains: they take rank 2
        // by default and the round ends.
        if (active.length === 1) {
          state.finishOrder.push(active[0]);
          events.push({ type: 'player_finished', seatId: active[0], rank: 2 });
        }
        return finishRound(state, state.finishOrder[0], events);
      }
      // First finisher: only a NUMBER card can earn a rank (power
      // finishes are blocked above), so the switch below simply
      // advances past the finished seat.
    } else {
      applyFinalDraw(state, card, events);
      return finishRound(state, seatId, events);
    }
  }

  if (boundaryPower) {
    // Boundary play: no pending stack, no skip, no reverse — only
    // the Wild colour choice takes effect.
    if (card.kind === 'wild' || card.kind === 'wild4') {
      state.currentColor = opts.chosenColor;
      events.push({ type: 'color_chosen', color: state.currentColor, seatId });
    }
    advance(state, 1);
  } else switch (card.kind) {
    case 'skip':
      events.push({ type: 'skipped', seatId: peekSeat(state, 1) });
      advance(state, 2);
      break;
    case 'reverse':
      state.direction *= -1;
      events.push({ type: 'reversed' });
      advance(state, state.seats.length === 2 ? 2 : 1); // 2-player: acts as skip
      break;
    case 'draw2':
      state.pendingDraw = stackingPlay ? state.pendingDraw + 2 : 2;
      state.pendingKind = 'draw2';
      events.push({ type: 'pending', seatId: peekSeat(state, 1), total: state.pendingDraw, kind: 'draw2' });
      advance(state, 1);
      break;
    case 'wild':
      state.currentColor = opts.chosenColor;
      events.push({ type: 'color_chosen', color: state.currentColor, seatId });
      advance(state, 1);
      break;
    case 'wild4': {
      // Bluff = player held another card of the color in effect (besides the +4).
      const bluff = hand.some(c => c.color === colorBefore);
      // prevColor is dormant metadata (v5.26.8: the +4 challenge rule
      // is removed, so nothing reads it); it changes no rule.
      state.lastWild4 = { seatId, bluff, prevColor: colorBefore };
      state.pendingDraw = stackingPlay ? state.pendingDraw + 4 : 4;
      state.pendingKind = 'wild4';
      state.currentColor = opts.chosenColor;
      events.push({ type: 'color_chosen', color: state.currentColor, seatId });
      events.push({ type: 'pending', seatId: peekSeat(state, 1), total: state.pendingDraw, kind: 'wild4' });
      advance(state, 1);
      break;
    }
    default: // number
      state.currentColor = card.color;
      advance(state, 1);
  }
  if (card.kind !== 'wild' && card.kind !== 'wild4' && card.color !== 'wild') {
    state.currentColor = card.color;
  }
  if (finishBlock) {
    // UNIFIED BOUNDARY RULE: a power card's next-player effect was
    // suppressed above (no pending, no skip, no reverse — only a Wild's colour stands); a number card has no
    // such effect to suppress. Now the blocked finisher draws
    // exactly 2 penalty cards; drawCards reshuffles across the
    // deck-exhaustion boundary as usual.
    if (state.unoSuspect === seatId) state.unoSuspect = null;
    if (state.unoDeadlineSeat === seatId) state.unoDeadlineSeat = null;
    drawCards(state, seatId, 2);
    events.push({ type: 'finish_blocked', seatId, power: finishBlock.power, unoUncalled: finishBlock.unoUncalled, count: 2 });
  }
  if (firstPlayPower && !finishBlock && !state.finishOrder.includes(seatId)) {
    // FIRST-PLAY tax: the opener's power card landed with its
    // next-player effect suppressed by the boundary rule above. A
    // blocked finish already paid the single +2 above, and a
    // recorded finisher keeps an empty hand — neither is taxed twice.
    if (state.unoSuspect === seatId) state.unoSuspect = null;
    if (state.unoDeadlineSeat === seatId) state.unoDeadlineSeat = null;
    drawCards(state, seatId, 2);
    events.push({ type: 'first_play_penalty', seatId, count: 2 });
  }
  closeUnoWindow(state, seatId);
  return { ok: true, events };
}

function peekSeat(state, steps) {
  const n = state.seats.length;
  let idx = state.turnIdx;
  let remaining = steps;
  while (remaining > 0) {
    idx = ((idx + state.direction) % n + n) % n;
    if (!state.finishOrder.includes(state.seats[idx])) remaining--;
  }
  return state.seats[idx];
}

function applyDraw(state, seatId) {
  if (state.phase !== 'playing') return err('The round is not running');
  if (currentSeatId(state) !== seatId) return err('Not your turn');
  if (state.drewCardId) return err('You already drew a card');
  const events = [];

  if (state.pendingDraw > 0) {
    const n = state.pendingDraw;
    drawCards(state, seatId, n);
    events.push({ type: 'took_pending', seatId, count: n });
    state.pendingDraw = 0;
    state.pendingKind = null;
    state.lastWild4 = null;
    closeUnoWindow(state, seatId);
    advance(state, 1);
    return { ok: true, events };
  }

  // RECIPE memory: drawing against the current colour marks it as a
  // colour this seat could not (or would not) answer — the starvation
  // signal the master bot aims Wilds at. Pending takes don't count:
  // taking a stack says nothing about the colour.
  if (state.memory && state.currentColor) {
    const arr = state.memory.starved[seatId] || (state.memory.starved[seatId] = []);
    if (!arr.includes(state.currentColor)) arr.push(state.currentColor);
  }
  const drawn = drawCards(state, seatId, 1);
  events.push({ type: 'drew', seatId, count: 1 });
  const card = drawn[0];
  if (card && canPlayOn(state, card)) {
    state.drewCardId = card.id; // player may play it or pass
    events.push({ type: 'drew_playable', seatId });
  } else {
    closeUnoWindow(state, seatId);
    advance(state, 1);
  }
  return { ok: true, events };
}

function applyPass(state, seatId) {
  if (state.phase !== 'playing') return err('The round is not running');
  if (currentSeatId(state) !== seatId) return err('Not your turn');
  if (!state.drewCardId) return err('You can only pass right after drawing');
  if (state.memory && state.currentColor) {
    const arr = state.memory.starved[seatId] || (state.memory.starved[seatId] = []);
    if (!arr.includes(state.currentColor)) arr.push(state.currentColor);
  }
  state.drewCardId = null;
  closeUnoWindow(state, seatId);
  advance(state, 1);
  return { ok: true, events: [{ type: 'passed', seatId }] };
}

function applyChallenge(state, seatId) {
  // v5.26.8 (owner order, 2026-11-27): the in-game +4 Wild Draw Four
  // challenge rule is REMOVED entirely — it caused disputes, and
  // nobody may challenge anymore. This stays exported as a hard
  // rejection so any stale client, bot path or replay that still
  // sends a challenge gets an error, never an outcome: no
  // challenge_won / challenge_lost event can ever fire again.
  // (The SOCIAL 1v1 / revenge / honour / board challenge invites
  // are a different feature and are untouched by this removal.)
  return err('Challenge is removed');
}

function applyCallUno(state, seatId) {
  if (state.unoSuspect === seatId) {
    state.unoSuspect = null;
    if (state.unoDeadlineSeat === seatId) state.unoDeadlineSeat = null;
    return { ok: true, events: [{ type: 'uno_called', seatId }] };
  }
  if (state.hands[seatId] && state.hands[seatId].length === 1) {
    if (state.unoDeadlineSeat === seatId) state.unoDeadlineSeat = null;
    return { ok: true, events: [{ type: 'uno_called', seatId }] };
  }
  return err('Nothing to call UNO on right now');
}

// HARD-FINISH rule 2: the room calls this when a player's UNO-call
// window expires. The deadline only bites while the player still sits
// on exactly 1 card and has not finished; otherwise the window is
// moot and simply closes (the catch rule may already have dealt the
// same +2 — whoever fires first wins, the second is a no-op).
function applyUnoPenalty(state, seatId) {
  if (state.phase !== 'playing') return err('The round is not running');
  if (state.unoDeadlineSeat !== seatId) return err('No UNO window is open for that player');
  state.unoDeadlineSeat = null;
  const hand = state.hands[seatId];
  if (!hand || hand.length !== 1 || state.finishOrder.includes(seatId)) {
    return { ok: true, events: [] };
  }
  if (state.unoSuspect === seatId) state.unoSuspect = null;
  drawCards(state, seatId, 2);
  return { ok: true, events: [{ type: 'uno_penalty', seatId, count: 2 }] };
}

function applyCatchUno(state, catcherId, targetId) {
  if (state.phase !== 'playing') return err('The round is not running');
  if (state.unoSuspect !== targetId) return err('That player is not catchable right now');
  if (catcherId === targetId) return err('You cannot catch yourself');
  drawCards(state, targetId, 2);
  state.unoSuspect = null;
  if (state.unoDeadlineSeat === targetId) state.unoDeadlineSeat = null;
  return { ok: true, events: [{ type: 'uno_caught', seatId: targetId, catcherId }] };
}

function applyTimeout(state, seatId) {
  if (state.phase === 'firstColor') {
    const color = mostCommonColor(state.hands[state.seats[0]]);
    return applyFirstColor(state, state.seats[0], color);
  }
  if (state.phase !== 'playing' || currentSeatId(state) !== seatId) return { ok: true, events: [] };
  if (state.drewCardId) return applyPass(state, seatId);
  const res = applyDraw(state, seatId);
  if (res.ok && state.drewCardId) { // drew a playable card but time is up: pass
    state.drewCardId = null;
    advance(state, 1);
  }
  if (res.ok) res.events.push({ type: 'timeout', seatId });
  return res;
}

function mostCommonColor(hand) {
  const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
  for (const c of hand) if (counts[c.color] !== undefined) counts[c.color]++;
  return COLORS.reduce((a, b) => (counts[b] > counts[a] ? b : a), 'red');
}

function err(message) { return { ok: false, error: message }; }

export {
  COLORS, buildDeck, handValue, createRound, topCard, currentSeatId,
  legalPlays, canPlayOn, applyFirstColor, applyPlay, applyDraw, applyPass,
  applyChallenge, applyCallUno, applyCatchUno, applyUnoPenalty, applyTimeout, mostCommonColor,
  POWER_CARD_KINDS, UNO_CALL_WINDOW_MS, isPowerCard,
};
