// UNO Adda — Sunset board (v5.26.7): ring-slots re-export.
//
// tests-new/edge-cases.js probes public/ring-slots.js FIRST for a
// ringSlots export (named, or default) and falls back to lifting
// ringSlots out of public/app.js when this file is absent. The
// canonical tables live in ./ring-geometry.js (which the
// ring-slots/ring-geometry suites import directly); this file is a
// one-line re-export so both probe paths resolve to the same
// implementation. Keep the three copies (module, re-export, app.js
// inline) in sync — the geometry suites guard each one.

export { ringSlots, RING_SLOTS, RING_PHOTO_D } from './ring-geometry.js';
