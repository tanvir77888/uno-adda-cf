UNO Adda — animations with TRUE alpha (fixed)
================================================
The WebM files Claude delivered had solid backgrounds, not transparency:
- the 11 level-frame videos and the +2/+4 and UNO-pop videos were on a
  BLACK background (alpha channel fully opaque despite alpha_mode=1);
- the other 27 FX videos were on a FLAT SOLID COLOUR background
  (gold, purple, blue, green, orange — a different colour per item).
As delivered they would have shown as black/coloured squares in the game.

What was done
--------------
Every file was re-processed frame-by-frame into APNG with a real alpha
channel (512x512, 15 fps, loop forever):
- black-background files: luminance-as-alpha
  (alpha = brightest colour channel, colours un-premultiplied).
- solid-colour-background files: chroma key on the flat background colour
  (background sampled from the frame edges each frame, soft threshold,
  colours un-keyed so the artwork keeps its true colours).
Every APNG was verified: real transparent pixels in the first, middle and
last frames, and a mid-animation frame was visually checked composited
over a magenta background.

How to use
----------
APNG plays natively in Chrome and Android WebView with true alpha — just
use it like a normal image, no special handling:
    <img src="fx_levelup_transparent.apng" alt="">
It loops forever by itself. Display size in the game is 40-200px, so the
512px source is more than enough. Do NOT use the original *_transparent
.webm files — they still have the solid backgrounds.

Files in this ZIP (39 APNGs, all OK)
------------------------------------
Level frames (luminance-as-alpha, black background):
  lvl01, lvl05, lvl10, lvl15, lvl15_glow, lvl20, lvl25, lvl30, lvl35,
  lvl45, lvl50_max  (all *_transparent.apng)
FX — power / pop (luminance-as-alpha, black background):
  fx_power_plus2, fx_power_plus4, fx_unopop  (all *_transparent.apng)
FX — chroma-keyed (flat colour background removed):
  fx_clan_bolt, fx_clan_crown, fx_clan_flame, fx_clan_moon, fx_clan_star,
  fx_clan_swords
  fx_dailygift, fx_division_bronze, fx_division_gold, fx_division_silver,
  fx_frameupgrade, fx_invite, fx_levelup, fx_loading, fx_logo,
  fx_mode_cards, fx_mode_friends, fx_mode_lightning, fx_mode_shield,
  fx_mode_swirl, fx_mode_target, fx_mode_trophy,
  fx_seasonbanner, fx_spinwheel, fx_xpstar
  (all *_transparent.apng)

NOT in this ZIP — use the transparent PNG + CSS animation instead
-----------------------------------------------------------------
  fx_coin — the coin's gold face is the SAME gold as its video
    background, so keying it out punches a hole through the star in the
    middle of the coin. Use fx_coin.png (truly transparent, from the
    original FX zip) with a CSS spin, e.g. a rotateY/rotate animation.
  fx_winpodium — the trophy and podium are the same gold as their video
    background, so keying leaves them ghostly and see-through. Use
    fx_winpodium.png (truly transparent, from the original FX zip) with
    a CSS float/bounce animation, plus falling-coin effects separately.

Notes
-----
- Total ZIP size is ~214 MB (APNG at 512px is heavy). If the game bundle
  needs to be smaller, re-encode these to 256px — at 40-200px display
  size nobody will see the difference.
- The original source WebMs are unchanged in:
    ~/workspace/user/files/UNO_Adda_FX_25MB_0_ajvp.zip
    ~/workspace/user/files/2_animations_0_do9c.zip
- If Claude ever re-exports true-alpha WebMs, those would replace these
  APNGs one-for-one (same base filenames, .webm instead of .apng).
