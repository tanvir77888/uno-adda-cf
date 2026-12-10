# UNO Adda — Game Assets Manifest

Generated: 2026-11-25. Sources:
- APNGs: `~/workspace/your_files/UNO_Adda_animations_alpha_fixed.zip` (39 files, 512x512, 15 fps, true alpha) — downscaled to 256x256, alpha + loop + per-frame durations preserved.
- Level frames: originally `~/workspace/user/files/level_frames__1.zip` (owner's PNGs + SVG per tier). **2026-11-25 frames-v2 swap (owner FINAL 16:39): the 10 PNGs were REPLACED by the new gold/crown/ribbon designs from `~/workspace/uno-adda-build/frames-v2/` (1024x1024 RGBA); the .svg files were NOT replaced and still show the v1 designs; `lvl15_glow.png` was rebuilt from the new LVL 15 frame + warm halo (the v1 glow file showed the old flat-silver frame and clashed). Old PNGs/SVGs/APNGs backed up to `~/workspace/uno-adda-build/frames-v1-backup/` (SHA256SUMS.txt). Level-frame APNGs rebuilt from the new frames (256x256, 36 frames, 15fps, 2.4s loop; overlay-only animation: twinkling sparkles, gem pulse, ring glint sweep, crown glint; LVL 15 + glow pulse).**
- FX PNGs: `~/workspace/user/files/UNO_Adda_FX_25MB_0_ajvp.zip` — only `fx_coin.png` and `fx_winpodium.png` (transparent PNGs; no APNG exists for these). No WebM copied (solid backgrounds).
- Shop: `~/workspace/your_files/UNO_Adda_shop_assets.zip` (19 PNGs), copied as-is.
- Screens: `~/workspace/your_files/UNO_Adda_screens_assets.zip` (16 PNGs + transitions.md) — REFERENCE ONLY, not served as game assets.
- Sheru: `~/workspace/uno-adda-build/sheru-bhai/assets/` (শেরু ভাই pet companion, v5.26.13 sheru-house-1, 2026-12-09) — 17 required WebPs only, encoded from transparent PNG masters in the same folder (owner's lion character; source picture `~/workspace/user/media_library/image/sheru-bhai-full-length-cutout-1024x1536.png`); square idle and the paw-on-chest comforting lose candidate are the adopted idle/lose art. Unlike the fx/shop/screen generations these are COMMITTED to git (display-size precedent: the 21 level-frame thumbs, c7b1c71) and staged explicitly by the release commit; PNG masters, `sheru-profile.webp` (NOT shipped — unreferenced in sheru.js), `sheru-bust-fade.webp` (excluded), `sheru-bust.webp` (dropped, reports 55/61 — square idle absorbed its job), `*-orig.*` backups and generation raws stay in scratch and do NOT ship.

## Totals
- `fx/`: 63.32 MB (66,390,693 B)
- `frames/`: 9.40 MB (9,854,181 B)
- `shop/`: 28.54 MB (29,922,373 B)
- `screens/`: 12.65 MB (13,260,927 B)
- `sheru/`: 0.26 MB (277,684 B)
- **All assets: 114.16 MB (119,705,858 B)**

Totals re-measured 2026-11-25 after the frames-v2 swap (shop/ grew +1,018,967 B since first writing — `frame_gold_transparent.png` was added 10:55, before this swap). 2026-11-26 v5.26.3: shop/ grew +1,891,496 B — 7 alpha-fixed `*_transparent.png` overlays (entry_portal, win_trophy, limited_crown, vip_badge, season_crescent, clan_flag, dailydeal_tag; 512x512 RGBA). 2026-12-09 v5.26.13: sheru/ added — 17 required WebPs only, 277,684 B (square idle; paw-on-chest comforting lose candidate; win/win-hero at h288; profile NOT shipped, bust-fade excluded and bust dropped — none is in this directory). Sizes re-measured from the final shipped files at integration.

## fx/ — 39 APNGs (33 at 256x256; 6 in-game FX regenerated 2026-11-26 at 128x128) + 2 transparent PNGs + README.txt

APNG downscale: 224,038,057 B (~213.7 MB) → 76,353,631 B (~72.8 MB).

2026-11-26 v5.26.3 APNG regen (memory): the 6 in-game FX APNGs (fx_power_plus2/plus4, fx_unopop, fx_levelup, fx_frameupgrade, fx_xpstar) were regenerated at 128x128, max 24 frames (uniform sampling, total loop time preserved); the 5 edge-bleed APNGs (fx_invite, fx_logo, fx_dailygift, fx_loading, fx_spinwheel) were re-keyed at 256x256 with original frame counts — opaque 1–2px border strip at the frame edge cleared to transparent (interior pixels verified byte-identical). Transparent column is now standardised on α=0 counts (was a mix of α<255 and α=0).
Every APNG verified after downscale: opens, 256x256, frame count preserved, >0 transparent pixels in first / middle / last frames.

Level-frame APNGs (lvl*_transparent.apng, 11 files) were REBUILT 2026-11-25 from the frames-v2 designs (256x256, 36 frames, 15fps, 2.4s seamless loop; overlay-only animation — twinkling sparkles, gem pulse, ring glint sweep, crown glint; LVL 15 + glow pulse). PIL read-back: all 36 frames, photo hole α 0 in every frame, ring α 255, animation moves (f0–f18 RGB diff 2.5–8.0), loop seam small (f35–f0 diff 0.4–3.4). Total 11 files: 28.27 MB (29,639,138 B), down from 31,445,309 B (v1, 45 frames each).

| File | Size | Dimensions | Frames | Transparent α=0 (first/mid/last px) | Status |
|---|---|---|---|---|
| fx_clan_bolt_transparent.apng | 800.7 KB (819,958 B) | 256x256 | 36 | 52,843/52,843/52,814 | OK |
| fx_clan_crown_transparent.apng | 891.3 KB (912,699 B) | 256x256 | 36 | 53,950/53,895/53,924 | OK |
| fx_clan_flame_transparent.apng | 912.1 KB (933,950 B) | 256x256 | 36 | 53,124/53,125/53,111 | OK |
| fx_clan_moon_transparent.apng | 806.8 KB (826,163 B) | 256x256 | 36 | 52,830/52,829/52,816 | OK |
| fx_clan_star_transparent.apng | 815.4 KB (834,940 B) | 256x256 | 36 | 52,828/52,829/52,821 | OK |
| fx_clan_swords_transparent.apng | 968.2 KB (991,479 B) | 256x256 | 36 | 52,885/52,886/52,876 | OK |
| fx_dailygift_transparent.apng | 1017.4 KB (1,041,860 B) | 256x256 | 45 | 54,561/51,420/54,561 | OK |
| fx_division_bronze_transparent.apng | 1.26 MB (1,315,977 B) | 256x256 | 36 | 45,014/44,180/52,831 | OK |
| fx_division_gold_transparent.apng | 1.24 MB (1,299,022 B) | 256x256 | 36 | 45,200/44,312/53,068 | OK |
| fx_division_silver_transparent.apng | 1.10 MB (1,152,653 B) | 256x256 | 36 | 44,907/44,097/52,865 | OK |
| fx_frameupgrade_transparent.apng | 290.1 KB (297,023 B) | 128x128 | 24 | 12,154/12,225/12,241 | OK |
| fx_invite_transparent.apng | 1.17 MB (1,222,985 B) | 256x256 | 36 | 49,888/49,399/49,393 | OK |
| fx_levelup_transparent.apng | 194.3 KB (198,987 B) | 128x128 | 24 | 13,880/13,859/13,870 | OK |
| fx_loading_transparent.apng | 1.26 MB (1,317,733 B) | 256x256 | 45 | 35,975/36,101/35,919 | OK |
| fx_logo_transparent.apng | 3.17 MB (3,320,260 B) | 256x256 | 60 | 44,773/39,936/44,737 | OK |
| fx_mode_cards_transparent.apng | 1.70 MB (1,787,274 B) | 256x256 | 36 | 39,492/39,661/39,502 | OK |
| fx_mode_friends_transparent.apng | 1.78 MB (1,869,446 B) | 256x256 | 36 | 38,640/38,657/38,578 | OK |
| fx_mode_lightning_transparent.apng | 1.87 MB (1,959,114 B) | 256x256 | 36 | 39,518/39,681/39,461 | OK |
| fx_mode_shield_transparent.apng | 1.77 MB (1,853,353 B) | 256x256 | 36 | 38,845/38,921/38,867 | OK |
| fx_mode_swirl_transparent.apng | 2.05 MB (2,149,819 B) | 256x256 | 36 | 38,974/39,114/39,055 | OK |
| fx_mode_target_transparent.apng | 2.05 MB (2,144,581 B) | 256x256 | 36 | 38,852/38,949/38,782 | OK |
| fx_mode_trophy_transparent.apng | 1.82 MB (1,905,171 B) | 256x256 | 36 | 38,866/38,974/38,817 | OK |
| fx_power_plus2_transparent.apng | 564.0 KB (577,501 B) | 128x128 | 24 | 1,945/3,690/2,186 | OK |
| fx_power_plus4_transparent.apng | 556.4 KB (569,717 B) | 128x128 | 24 | 1,946/3,691/2,186 | OK |
| fx_seasonbanner_transparent.apng | 758.7 KB (776,957 B) | 256x256 | 36 | 55,760/55,800/55,871 | OK |
| fx_spinwheel_transparent.apng | 3.06 MB (3,204,485 B) | 256x256 | 45 | 34,982/34,955/34,961 | OK |
| fx_unopop_transparent.apng | 729.3 KB (746,845 B) | 128x128 | 24 | 5,465/5,542/5,576 | OK |
| fx_xpstar_transparent.apng | 179.8 KB (184,122 B) | 128x128 | 24 | 14,193/14,199/14,196 | OK |
| lvl01_transparent.apng | 0.87 MB (910,944 B) | 256x256 | 36 | 57,820/57,763/57,811 | OK |
| lvl05_transparent.apng | 1.33 MB (1,396,830 B) | 256x256 | 36 | 50,945/50,922/50,963 | OK |
| lvl10_transparent.apng | 1.87 MB (1,957,335 B) | 256x256 | 36 | 48,836/48,817/48,849 | OK |
| lvl15_glow_transparent.apng | 3.31 MB (3,474,801 B) | 256x256 | 36 | 30,705/30,705/30,742 | OK |
| lvl15_transparent.apng | 3.05 MB (3,203,445 B) | 256x256 | 36 | 30,735/30,735/30,796 | OK |
| lvl20_transparent.apng | 3.58 MB (3,749,428 B) | 256x256 | 36 | 33,375/33,370/33,383 | OK |
| lvl25_transparent.apng | 2.21 MB (2,315,901 B) | 256x256 | 36 | 46,345/46,329/46,343 | OK |
| lvl30_transparent.apng | 2.89 MB (3,030,972 B) | 256x256 | 36 | 39,207/39,204/39,209 | OK |
| lvl35_transparent.apng | 3.06 MB (3,209,424 B) | 256x256 | 36 | 35,634/35,630/35,657 | OK |
| lvl45_transparent.apng | 2.84 MB (2,980,592 B) | 256x256 | 36 | 41,239/41,236/41,239 | OK |
| lvl50_max_transparent.apng | 3.25 MB (3,409,466 B) | 256x256 | 36 | 34,382/34,375/34,382 | OK |
| fx_coin.png | 231.5 KB (237,075 B) | 1024x1024 | PNG (static) | 43,968 transparent px (α=0) | OK |
| fx_winpodium.png | 289.9 KB (296,834 B) | 1024x1024 | PNG (static) | 43,817 transparent px (α=0) | OK |
| README.txt | 3.5 KB (3,572 B) | — | alpha-fix notes from source zip | — | OK |

## frames/ — 11 level-frame tiers (PNG + SVG per tier; PNGs = frames-v2 redesign 2026-11-25, SVGs still v1)

| File | Size | Dimensions |
|---|---|---|
| lvl01.png | 282.8 KB (289,563 B) | 1024x1024 RGBA |
| lvl01.svg | 1.7 KB (1,775 B) | SVG (vector) |
| lvl05.png | 425.3 KB (435,559 B) | 1024x1024 RGBA |
| lvl05.svg | 3.4 KB (3,452 B) | SVG (vector) |
| lvl10.png | 693.2 KB (709,888 B) | 1024x1024 RGBA |
| lvl10.svg | 2.6 KB (2,634 B) | SVG (vector) |
| lvl15.png | 932.3 KB (954,649 B) | 1024x1024 RGBA |
| lvl15.svg | 3.5 KB (3,615 B) | SVG (vector) |
| lvl15_glow.png | 997.1 KB (1,021,043 B) | 1024x1024 RGBA |
| lvl15_glow.svg | 4.6 KB (4,698 B) | SVG (vector) |
| lvl20.png | 1.21 MB (1,273,519 B) | 1024x1024 RGBA |
| lvl20.svg | 3.9 KB (3,984 B) | SVG (vector) |
| lvl25.png | 769.6 KB (788,059 B) | 1024x1024 RGBA |
| lvl25.svg | 7.6 KB (7,810 B) | SVG (vector) |
| lvl30.png | 970.4 KB (993,704 B) | 1024x1024 RGBA |
| lvl30.svg | 4.6 KB (4,698 B) | SVG (vector) |
| lvl35.png | 1.02 MB (1,069,060 B) | 1024x1024 RGBA |
| lvl35.svg | 6.5 KB (6,607 B) | SVG (vector) |
| lvl45.png | 1.10 MB (1,152,676 B) | 1024x1024 RGBA |
| lvl45.svg | 6.5 KB (6,613 B) | SVG (vector) |
| lvl50_max.png | 1.06 MB (1,109,599 B) | 1024x1024 RGBA |
| lvl50_max.svg | 10.7 KB (10,976 B) | SVG (vector) |

Tiers: lvl01, lvl05, lvl10, lvl15, lvl15_glow, lvl20, lvl25, lvl30, lvl35, lvl45, lvl50_max.

PNGs: frames-v2 redesign (owner FINAL 2026-11-25 16:39) — gold ring, crown, purple gems, ribbon with level; PIL-verified (centre α 0, ring/crown/ribbon α 255); phone-size check at 120px + 200px over the owner's photo: photo fully visible in every ring, ribbon legible, 10/10 PASS. Known accepted caveats: LVL 25 ring thinner than neighbours (128px band vs 216–222px at full res); LVL 50 two tiny green remnants at the ring inner edge, invisible at game sizes. SVGs: still the v1 designs (game serves PNGs for display, per level-frames.js).

## shop/ — 27 PNGs (16 shop items + shop icon + offer banner + popup panel + frame_gold_transparent + 7 v5.26.3 alpha-fixed *_transparent overlays)

| File | Size | Dimensions |
|---|---|---|
| bundle_chest.png | 1.49 MB (1,560,504 B) | 1600x1600 RGB |
| cardback_midnight.png | 1.44 MB (1,512,173 B) | 1600x1600 RGB |
| cardback_neon.png | 1.30 MB (1,361,742 B) | 1600x1600 RGB |
| cardtheme_fan.png | 738.9 KB (756,637 B) | 1600x1600 RGB |
| clan_flag.png | 821.5 KB (841,254 B) | 1600x1600 RGB |
| clan_flag_transparent.png | 167.6 KB (171,597 B) | 512x512 RGBA |
| dailydeal_tag.png | 964.5 KB (987,648 B) | 1600x1600 RGB |
| dailydeal_tag_transparent.png | 173.0 KB (177,145 B) | 512x512 RGBA |
| emoji_pack.png | 969.6 KB (992,853 B) | 1600x1600 RGB |
| entry_portal.png | 1.80 MB (1,884,782 B) | 1600x1600 RGB |
| entry_portal_transparent.png | 378.0 KB (387,038 B) | 512x512 RGBA |
| frame_gold.png | 1.70 MB (1,782,257 B) | 1600x1600 RGB |
| frame_gold_transparent.png | 995.1 KB (1,018,967 B) | 1024x1024 RGBA |
| gift_box.png | 1.29 MB (1,354,184 B) | 1600x1600 RGB |
| limited_crown.png | 1.59 MB (1,662,536 B) | 1600x1600 RGB |
| limited_crown_transparent.png | 318.3 KB (325,976 B) | 512x512 RGBA |
| nameglow_plate.png | 1.49 MB (1,567,268 B) | 1600x1600 RGB |
| offer_banner.png | 1.82 MB (1,912,358 B) | 3200x800 RGB |
| popup_panel.png | 1.35 MB (1,414,742 B) | 1600x1600 RGB |
| season_crescent.png | 1.01 MB (1,059,525 B) | 1600x1600 RGB |
| season_crescent_transparent.png | 205.6 KB (210,580 B) | 512x512 RGBA |
| shop_icon.png | 1.02 MB (1,070,045 B) | 1600x1600 RGB |
| table_theme.png | 1.84 MB (1,928,659 B) | 1600x1600 RGB |
| vip_badge.png | 1.29 MB (1,351,328 B) | 1600x1600 RGB |
| vip_badge_transparent.png | 254.5 KB (260,614 B) | 512x512 RGBA |
| win_trophy.png | 1.92 MB (2,011,415 B) | 1600x1600 RGB |
| win_trophy_transparent.png | 350.1 KB (358,546 B) | 512x512 RGBA |

## screens/ — 16 screen PNGs + transitions.md (REFERENCE ONLY)

| File | Size | Dimensions |
|---|---|---|
| screen_classic.png | 603.8 KB (618,341 B) | 1120x2240 RGB |
| screen_division.png | 658.3 KB (674,144 B) | 1120x2240 RGB |
| screen_friends.png | 693.0 KB (709,666 B) | 1120x2240 RGB |
| screen_friendsroom.png | 502.1 KB (514,125 B) | 1120x2240 RGB |
| screen_gametable.png | 1.66 MB (1,745,065 B) | 1120x2240 RGB |
| screen_gowild.png | 1.18 MB (1,236,639 B) | 1120x2240 RGB |
| screen_home.png | 667.5 KB (683,535 B) | 1120x2240 RGB |
| screen_leaderboard.png | 706.3 KB (723,257 B) | 1120x2240 RGB |
| screen_missions.png | 392.0 KB (401,449 B) | 1008x2128 RGB |
| screen_profile.png | 1.26 MB (1,320,079 B) | 1120x2240 RGB |
| screen_quickmatch.png | 550.8 KB (563,986 B) | 1120x2240 RGB |
| screen_results.png | 471.3 KB (482,632 B) | 1120x2240 RGB |
| screen_roomlobby.png | 811.0 KB (830,490 B) | 1120x2240 RGB |
| screen_settings.png | 535.8 KB (548,695 B) | 1008x2128 RGB |
| screen_spin.png | 1.30 MB (1,362,856 B) | 1120x2240 RGB |
| screen_tournament.png | 825.0 KB (844,763 B) | 1120x2240 RGB |
| transitions.md | 1.2 KB (1,205 B) | Markdown |

## sheru/ — 17 required WebPs (idle, turn, skip/reverse/plus2/wild/plus4 play+recv, uno, win, win-hero, lose, sad)

শেরু ভাই pet companion art (v5.26.13 sheru-house-1, 2026-12-09). Provenance: owner's lion character (white lion, cream suit, sunglasses, gold chain), source picture `~/workspace/user/media_library/image/sheru-bhai-full-length-cutout-1024x1536.png` (1024x1536, clean alpha); emotion/surface PNG masters generated and kept in `~/workspace/uno-adda-build/sheru-bhai/assets/` (master sha256 prefixes in that folder's EMOTION-ASSETS.md / ASSET-NOTES.md). Idle is the adopted square idle (288x288, from the square master); lose is the adopted paw-on-chest comforting candidate. Encode: WebP with alpha, quality 85 / alpha_quality 85, method 6, Lanczos resize; emotion set at height 288px (plus2-play 216x216; win/win-hero at h288 — final dimensions/sizes re-measured at integration). WebP only — no PNG twins ship (PNG masters are 5-7x larger; alpha WebP is supported by every realistic client). Alpha extrema (0,255) verified on the emotion encodes. `sheru-profile.webp` is NOT shipped (unreferenced in sheru.js), `sheru-bust-fade.webp` (floating-mini fade variant) is excluded, and `sheru-bust.webp` is dropped (reports 55/61 — square idle absorbed its seat/leaderboard-mini job; scratch master only) — none must be copied into the worktree.

These files are committed to git (small display-size precedent — cf. the 21 tracked level-frame thumbs), unlike the deploy-only fx/shop/screen generations above; a clean worktree therefore always has the Sheru art. Byte gate: `du -sb public/assets/sheru/` must be ≤ 307,200 B (300 KiB, report 13; enforced by the release commit script, which also hard-fails if profile, bust-fade or bust is present in the directory). The required 17 measured 277,684 B in the final shipped worktree files (29,516 B under the gate, bust dropped, win/win-hero at h288) — this table's sizes were re-measured from those files at integration.

| File | Size | Dimensions |
|---|---|---|
| sheru-idle.webp | 16.3 KB (16,656 B) | 288x288 RGBA |
| sheru-turn.webp | 15.8 KB (16,228 B) | 288x288 RGBA |
| sheru-skip-play.webp | 14.6 KB (14,984 B) | 288x288 RGBA |
| sheru-skip-recv.webp | 14.1 KB (14,440 B) | 288x288 RGBA |
| sheru-reverse-play.webp | 15.7 KB (16,068 B) | 288x288 RGBA |
| sheru-reverse-recv.webp | 15.0 KB (15,406 B) | 288x288 RGBA |
| sheru-plus2-play.webp | 15.6 KB (15,964 B) | 216x216 RGBA |
| sheru-plus2-recv.webp | 13.4 KB (13,758 B) | 288x288 RGBA |
| sheru-wild-play.webp | 18.2 KB (18,658 B) | 288x288 RGBA |
| sheru-wild-recv.webp | 15.5 KB (15,894 B) | 288x288 RGBA |
| sheru-plus4-play.webp | 17.6 KB (18,036 B) | 288x288 RGBA |
| sheru-plus4-recv.webp | 15.6 KB (15,940 B) | 288x288 RGBA |
| sheru-uno.webp | 17.5 KB (17,970 B) | 288x288 RGBA |
| sheru-win.webp | 15.8 KB (16,132 B) | 288x288 RGBA |
| sheru-win-hero.webp | 18.4 KB (18,822 B) | 288x288 RGBA |
| sheru-lose.webp | 17.1 KB (17,488 B) | 288x288 RGBA |
| sheru-sad.webp | 14.9 KB (15,240 B) | 288x288 RGBA |

## Failures

None. All 39 APNGs downscaled and verified; no 512px original was left in place. No WebM files were copied.
