// UNO Adda Sheru Bhai (owner 2026-12-09): every player auto-gets him, all see
// all. Skip/Reverse/+2/Wild/+4 played+received, UNO, win/lose/turn/idle/sad.
// Treasure from TOTAL wins, never shrinks. No deps, window.Sheru, no-DOM safe;
// sheru.css REQUIRED (all layout/motion there, none injected). Full docs: reports/.
// WIRING: load before app.js; init(); petHtml(key,wins,'seat'|'profile'|
// 'leaderboard'); syncSeats(ringSeats,{count,squeezed})+clearSeats() seat layer;
// onEvent(e,msg) in handleEvents(); onSnapshot(msg) after render; noteLocalUno(seatId)
// optional (uno_called echo suppressed 1.5s); setTurn/updateWins/resetAll/
// setEmotion/setBaseline. KEY: seat id at table, playerId profile/lb.
// ASSETS WebP only: assets/sheru/sheru-<emotion>.webp (RELATIVE: root page
// resolves it to /assets/... = SW precache URL; file:// harness works too),
// emotion in idle turn
// skip-play/recv reverse-play/recv plus2-play/recv wild-play/recv plus4-play/recv
// uno win win-hero lose sad (server kind stays 'draw2').
// Missing->idle->lion fallback:
// load stamps .sheru-loaded; idle failure .sheru-error, IMG hidden only.
// treasureSVG(wins,{size}) <48 mini <96 mid else full; TIERS 0/1/5/15/30/50/80/
// 150 wins: empty-pouch first-coins small-pile big-pile chest crown throne
// legendary (.bn==.name).
// CLASSES (exact CSS contract): root sheru sheru-pet sheru-seat|profile|
// leaderboard(+sheru-mini) wealth-0..7 emo-<emotion>+emo-teasing|surprised|roar|
// sad|curious|excited|dance|turn sheru-still(reduced/degrade>=2) sheru-pop
// (animationend+600ms, max2 popping, 3rd+ static) sheru-loaded/error wealth-grow.
// House life (CSS owns all motion): root sheru-light-warm (idle/turn/other) |
// sheru-light-celebrate (win/win-hero) | sheru-light-pulse (uno) |
// sheru-light-dim (plus4-recv/sad/lose), swapped in paint() with emotion;
// sheru-emerge ~1s on match/round start (status ->playing, or a seat node
// created mid-match; skipped when sheru-still). SVG light hooks for CSS:
// .sh-halo/.sheru-door-glow, .sh-door-glow/.sheru-doorway,
// .sheru-house-lamp (windows), .sh-tail (folded-in tail).
// Treasure = front-yard/doorstep corner
// INSIDE the pet footprint (.sheru-treasure-doorstep, after body so it
// paints over the house step); CSS anchors/mirrors by zone, never fully
// beside/outside. Idle life (EVERY seat, phase-offset via
// --sheru-life-phase + staggered timers; CSS transform/opacity only):
// sheru-life-breathe baseline + sheru-life-sway|look|stretch|door
// transients, ONLY on idle/turn baseline with no emotion timer;
// paint() strips them the instant an emotion fires. One 700ms timer;
// paused+stripped when document.hidden, reduced-motion, or degrade>=1
// (ambient sheds first). Pops keep MAX_ANIM discipline, untouched.
// Seat: sheru-zone-<bottom|top|side>-<left|right|centre> sheru-me sheru-dim,
// inline left/top%; layer ring-n<count>, --sheru-shrink:4px squeezed. Kids
// (DOM order = paint order: house behind, Sheru in front, treasure doorstep):
// sheru-house>svg.sheru-house-svg (inline SVG royal den, zero assets;
// FIRST child INSIDE the pet node, never a #sheru-layer child — syncSeats
// deletes unknown layer children; seat/profile only, never leaderboard
// mini, never private petHtml(null,null,'profile') = wealth leak;
// wrapper+svg aria-hidden, svg focusable=false, no role/label/title/
// tabindex/SMIL, per-instance gradient ids, guarded build: house or
// treasure failure degrades to pet-without-it, never no pet)
// sheru-fallback sheru-body>img.sheru-img sheru-treasure-<tierId>>
// svg.sheru-treasure-svg(+path.sheru-spark,+span.sheru-treasure-label profile)
// sheru-sparkles>i*3. Attrs data-sheru-key/-emotion/-wealth/-wealth-tier.
// NOT emitted: sheru-right/flip/crowded/static glow-* treasure-beside.
// onEvent(e,msg) enriches raw server events from msg (seats/team, batch
// played, game direction/current/pending, lastRound winner2): victim
// emotions only from victim events (skipped/reversed/pending/took_pending/
// final_draw/color_chosen), never inferred from played. color_chosen plain
// wild -> wild-recv next seat; reversed -> reverse-recv all other active
// seats (2P: the other seat), ordered from the new direction; round_end
// winner win-hero, teammate/rank2 win, rest lose; player_finished rank1
// win-hero rank2 win. Events before first onSnapshot for a room and all
// first_* opening-flip events are suppressed. Queue max2, hold 2.2s
// (win/win-hero/lose 4s), 400ms dedupe, settles turn/idle.
// onSnapshot arms the room, turn diff + wins-up sparkle, roundEnd winner
// win-hero once (end strip petHtml keys by winner seatId); FIRST per
// room.code stale (returns {first,suppressed,...}); null-wins never sparkle.
(function(global){'use strict';
const AB='assets/sheru/',HOLD=2200,LONG_HOLD=4000,DEDUPE=400,
MAX_QUEUE=2,MAX_KEYS=64,GROW_MS=1000,POP_MS=600,MAX_ANIM=2,
DHON='\u09A7\u09A8\u09AD\u09BE\u09A8\u09CD\u09A1\u09BE\u09B0',
JOY='\u099C\u09AF\u09BC',SHERU='\u09B6\u09C7\u09B0\u09C1 \u09AD\u09BE\u0987',
EMOS=['idle','turn','skip-play','skip-recv','reverse-play','reverse-recv','plus2-play','plus2-recv','wild-play','wild-recv','plus4-play','plus4-recv','uno','win','win-hero','lose','sad'],
PRIO={idle:0,turn:20,'reverse-recv':40,'wild-recv':40,'skip-play':50,'reverse-play':50,'plus2-play':50,'wild-play':50,'plus4-play':50,'skip-recv':60,sad:65,'plus2-recv':70,uno:80,'plus4-recv':90,win:100,'win-hero':100,lose:100},
GRP={'skip-play':'teasing','reverse-play':'teasing','skip-recv':'surprised','reverse-recv':'surprised','plus2-play':'excited','wild-play':'excited',uno:'excited','plus4-play':'roar','plus2-recv':'sad','plus4-recv':'sad',lose:'sad','wild-recv':'curious',win:'dance','win-hero':'dance',turn:'turn'},
BN=['\u0996\u09BE\u09B2\u09BF \u09A5\u09B2\u09BF','\u09AA\u09CD\u09B0\u09A5\u09AE \u09AE\u09C1\u09A6\u09CD\u09B0\u09BE','\u099B\u09CB\u099F \u09B8\u09CB\u09A8\u09BE\u09B0 \u09B8\u09CD\u09A4\u09C2\u09AA','\u09AC\u09A1\u09BC \u09B8\u09CB\u09A8\u09BE\u09B0 \u09B8\u09CD\u09A4\u09C2\u09AA','\u09B8\u09CB\u09A8\u09BE\u09B0 \u09B8\u09BF\u09A8\u09CD\u09A6\u09C1\u0995','\u09B8\u09CB\u09A8\u09BE\u09B0 \u09AE\u09C1\u0995\u09C1\u099F','\u09B8\u09BF\u0982\u09B9\u09BE\u09B8\u09A8','\u0995\u09BF\u0982\u09AC\u09A6\u09A8\u09CD\u09A4\u09BF \u09A7\u09A8\u09AD\u09BE\u09A8\u09CD\u09A1\u09BE\u09B0'],
WT=[[0,'empty-pouch'],[1,'first-coins'],[5,'small-pile'],[15,'big-pile'],
[30,'chest'],[50,'crown'],[80,'throne'],[150,'legendary']]
.map((a,i)=>({min:a[0],id:a[1],key:a[1],index:i,bn:BN[i],name:BN[i]})),
SIZES={seat:'seat',profile:'profile',leaderboard:'leaderboard',
sm:'leaderboard',mini:'leaderboard',md:'seat',lg:'profile'},
CARD={skip:'skip-play',reverse:'reverse-play',draw2:'plus2-play',
wild:'wild-play',wild4:'plus4-play'};const cw=w=>{const n=Math.floor(Number(w));return isFinite(n)&&n>0?n:0;};
const wTier=(wins)=>{const w=cw(wins);let t=WT[0];
for(const x of WT)if(w>=x.min)t=x;else break;return t;}
const tProg=(wins)=>{const w=cw(wins),t=wTier(w),
hi=t.index<7?WT[t.index+1].min:600;if(w<=t.min)return 0;
return Math.min(1,Math.max(0,(Math.log1p(w)-Math.log1p(t.min))/
(Math.log1p(hi)-Math.log1p(t.min))));}
const nextAt=w=>{const t=wTier(w);
return t.index<7?WT[t.index+1].min:null;},
isEmo=e=>EMOS.includes(e),
prioOf=e=>PRIO[e]!=null?PRIO[e]:0,
holdMs=e=>e==='win'||e==='win-hero'||e==='lose'?LONG_HOLD:HOLD,
eAsset=e=>AB+'sheru-'+(isEmo(e)?e:'idle')+'.webp',
szClass=s=>SIZES[s]||'seat',
esc=s=>String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;')
.replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'),
emoCls=e=>{const g=GRP[e];
return 'emo-'+e+(g&&g!==e?' emo-'+g:'');};
let uidN=0;
const treasureSVG=(wins,opts={})=>{
const w=cw(wins),size=opts.size||120,tier=wTier(w).index,
p=tProg(w),detail=opts.detail||(size<48?'mini':size<96?'mid':'full'),
animate=opts.animate!==false&&detail==='full',uid='st'+(++uidN),
beyond=tier===7?1-Math.exp(-Math.max(0,w-150)/260):0,
grow=.84+.26*p+.16*beyond,BASE=82,G=`url(#${uid}g)`,GD=`url(#${uid}d)`,
parts=[],F=`fill="${G}"`,D=`fill="${GD}"`,B='stroke="#B97E10" stroke-width="',K='stroke="#8A5A00" stroke-width="';let seed=(1234+tier*777)>>>0;
const rand=()=>(seed=(seed*1664525+1013904223)>>>0)/4294967296,
_=n=>Math.round(n*10)/10,
coin=(x,y,r)=>`<circle cx="${_(x)}" cy="${_(y)}" r="${_(r)}" ${F} ${B}${_(r*.28)}"/>`+
(detail==='full'?`<circle cx="${_(x)}" cy="${_(y)}" r="${_(r*.55)}" fill="none" stroke="#E8A91C" stroke-width="${_(r*.2)}"/>`:''),
gem=(x,y,s,f)=>`<path d="M${_(x)} ${_(y-s)} L${_(x+s*.75)} ${_(y)} L${_(x)} ${_(y+s)} L${_(x-s*.75)} ${_(y)} Z" fill="${f}" stroke="rgba(0,0,0,.25)" stroke-width="0.6"/>`;
const pile=(cx,baseY,hw,h,coins)=>{
let s=`<path d="M${_(cx-hw)} ${baseY} Q${_(cx-hw*.55)} ${_(baseY-h*1.15)} ${cx} ${_(baseY-h)} Q${_(cx+hw*.55)} ${_(baseY-h*1.15)} ${_(cx+hw)} ${baseY} Z" ${F} ${B}1.4"/><path d="M${_(cx-hw)} ${baseY} Q${cx} ${_(baseY-h*.34)} ${_(cx+hw)} ${baseY} Z" fill="rgba(150,90,0,.28)"/>`;
const n=detail==='mini'?Math.ceil(coins/3):coins;
for(let i=0;i<n;i++){const dx=(rand()*2-1)*hw*.88;
s+=coin(cx+dx,baseY-h*(1-Math.pow(dx/hw,2))+2+rand()*h*.34,3.1+rand()*1.7);}
return s;}
const stack=(x,baseY,count)=>{let s='';
for(let i=0;i<count;i++)s+=`<ellipse cx="${x}" cy="${_(baseY-i*3.4)}" rx="7" ry="2.7" fill="${i%2?'#F6C445':'#FFD968'}" ${B}0.9"/>`;
return s;}
const pouch=(cx,baseY,filled)=>{const b=filled?17:14,top=filled?34:36;
let s=`<path d="M${cx-6} ${baseY-top} Q${cx-b} ${_(baseY-top*.55)} ${_(cx-b*.92)} ${baseY-8} Q${_(cx-b*.7)} ${baseY} ${cx} ${baseY} Q${_(cx+b*.7)} ${baseY} ${_(cx+b*.92)} ${baseY-8} Q${cx+b} ${_(baseY-top*.55)} ${cx+6} ${baseY-top} Z" fill="${filled?'#9A5B2E':'#8A7358'}" stroke="#5E3A1A" stroke-width="1.6"/><path d="M${cx-7} ${baseY-top-1} Q${cx} ${baseY-top-7} ${cx+7} ${baseY-top-1} L${cx+5} ${baseY-top+4} Q${cx} ${baseY-top} ${cx-5} ${baseY-top+4} Z" fill="${filled?'#7C4622':'#6E5A44'}" stroke="#5E3A1A" stroke-width="1.4"/><rect x="${cx-8}" y="${baseY-top+3}" width="16" height="4.4" rx="2.2" fill="#C0392B"/>`;
if(filled)s+=coin(cx-16,baseY-3,4.4)+coin(cx+17,baseY-2.4,4)+coin(cx+11,baseY-6.5,3.6);
return s;}
const chest=(cx,baseY,sc)=>{const bw=62*sc,bh=30*sc,x=cx-bw/2,y=baseY-bh;
let s=`<path d="M${_(x+3)} ${_(y-2)} Q${cx} ${_(y-30*sc)} ${_(x+bw-3)} ${_(y-2)} L${_(x+bw-8)} ${_(y-8*sc)} Q${cx} ${_(y-34*sc)} ${_(x+8)} ${_(y-8*sc)} Z" fill="#7C4622" stroke="#4E2A10" stroke-width="1.6"/>`;
s+=pile(cx,y+4*sc,bw*.46,17*sc*grow,14);
s+=`<rect x="${_(x)}" y="${_(y)}" width="${_(bw)}" height="${_(bh)}" rx="4" fill="#9A5B2E" stroke="#4E2A10" stroke-width="1.8"/><rect x="${_(x)}" y="${_(y+bh*.42)}" width="${_(bw)}" height="${_(4.5*sc)}" fill="#6E3F1D"/>`;
for(const fx of[.08,.5,.92])s+=`<rect x="${_(x+bw*fx-2.6*sc)}" y="${_(y)}" width="${_(5.2*sc)}" height="${_(bh)}" ${D}/>`;
return s+`<rect x="${_(cx-6*sc)}" y="${_(y+bh*.3)}" width="${_(12*sc)}" height="${_(14*sc)}" rx="2.5" ${F} ${K}1.3"/><circle cx="${cx}" cy="${_(y+bh*.3+6*sc)}" r="${_(2.6*sc)}" fill="#5E3A00"/>`+
coin(x-4,baseY-3,4.2)+coin(x+bw+5,baseY-2.6,3.8)+coin(x+bw+12,baseY-5.5,3.3);}
const crown=(cx,cy,sc)=>{
let s=`<path d="M${_(cx-19*sc)} ${_(cy)} L${_(cx-21*sc)} ${_(cy-17*sc)} L${_(cx-9*sc)} ${_(cy-8*sc)} L${cx} ${_(cy-22*sc)} L${_(cx+9*sc)} ${_(cy-8*sc)} L${_(cx+21*sc)} ${_(cy-17*sc)} L${_(cx+19*sc)} ${_(cy)} Z" ${F} ${K}${_(1.5*sc)}" stroke-linejoin="round"/><rect x="${_(cx-19*sc)}" y="${_(cy)}" width="${_(38*sc)}" height="${_(6.5*sc)}" rx="${_(2.5*sc)}" ${D} stroke="#8A5A00" stroke-width="${_(1.2*sc)}"/>`;
if(detail!=='mini'){s+=gem(cx,cy-9*sc,4.4*sc,'#E33E5A')+
gem(cx-12*sc,cy-4.5*sc,3.2*sc,'#2E9BE6')+gem(cx+12*sc,cy-4.5*sc,3.2*sc,'#27B463');
for(const dx of[-21,0,21])s+=coin(cx+dx*sc,cy-(dx===0?25:20)*sc,3*sc);}
return s;}
const throne=(cx,baseY,sc)=>{const bw=54*sc,top=baseY-72*sc;
let s=`<path d="M${_(cx-bw/2)} ${baseY} L${_(cx-bw/2)} ${_(top+16*sc)} Q${_(cx-bw/2)} ${_(top)} ${_(cx-bw/4)} ${_(top+2*sc)} Q${cx} ${_(top-8*sc)} ${_(cx+bw/4)} ${_(top+2*sc)} Q${_(cx+bw/2)} ${_(top)} ${_(cx+bw/2)} ${_(top+16*sc)} L${_(cx+bw/2)} ${baseY} Z" fill="#7B1E3B" stroke="${GD}" stroke-width="${_(4.5*sc)}"/><path d="M${_(cx-bw/2+8*sc)} ${baseY} L${_(cx-bw/2+8*sc)} ${_(top+18*sc)} Q${cx} ${_(top+4*sc)} ${_(cx+bw/2-8*sc)} ${_(top+18*sc)} L${_(cx+bw/2-8*sc)} ${baseY} Z" fill="#9B2449"/>`;
if(detail!=='mini')for(const dx of[-bw/2,0,bw/2])
s+=coin(cx+dx,top-(dx===0?4.5:1)*sc,4*sc);
return s;}
const sparkles=(count,spread)=>{if(detail==='mini'||count<=0)return'';
let s='';for(let i=0;i<count;i++){const x=60+(rand()*2-1)*spread,
y=14+rand()*52,r=2.6+rand()*3.2;
s+=`<path${animate?` class="sheru-spark" style="animation-delay:${(i*.37).toFixed(2)}s"`:''} d="M${_(x)} ${_(y-r)} L${_(x+r*.28)} ${_(y-r*.28)} L${_(x+r)} ${_(y)} L${_(x+r*.28)} ${_(y+r*.28)} L${_(x)} ${_(y+r)} L${_(x-r*.28)} ${_(y+r*.28)} L${_(x-r)} ${_(y)} L${_(x-r*.28)} ${_(y-r*.28)} Z" fill="#FFF3B0"/>`;}
return s;}
if(detail!=='mini')parts.push(`<ellipse cx="60" cy="${BASE+3}" rx="${tier===0?20:46}" ry="4.5" fill="rgba(0,0,0,.22)"/>`);
if(tier===7)parts.push(`<circle cx="60" cy="46" r="${_(34+14*beyond)}" fill="url(#${uid}h)"/>`);
switch(tier){
case 0:parts.push(pouch(60,BASE,false));break;
case 1:parts.push(pouch(60,BASE,true));break;
case 2:parts.push(pile(60,BASE,30*grow,24*grow,10+Math.round(8*p)));break;
case 3:parts.push(stack(16,BASE,3+Math.round(3*p)),
stack(104,BASE,2+Math.round(3*p)),
pile(60,BASE,40*grow,30*grow,16+Math.round(10*p)));
if(detail==='full')parts.push(gem(44,BASE-12,4,'#E33E5A'),
gem(76,BASE-9,3.6,'#2E9BE6'));break;
case 4:parts.push(chest(60,BASE,.92+.14*p));break;
case 5:parts.push(stack(13,BASE,4+Math.round(3*p)),
stack(107,BASE,4+Math.round(3*p)),
pile(60,BASE,42*grow,32*grow,18+Math.round(10*p)),
crown(60,BASE-32*grow-2,.92));
if(detail==='full')parts.push(gem(38,BASE-10,4,'#27B463'),
gem(84,BASE-13,4.2,'#E33E5A'));break;
case 6:parts.push(throne(60,BASE,.94),
pile(60,BASE,44*grow,27*grow,18+Math.round(10*p)),
crown(60,BASE-27*grow-1,.8));break;
case 7:parts.push(throne(60,BASE,1),
stack(11,BASE,6+Math.round(5*beyond)),
stack(109,BASE,6+Math.round(5*beyond)),
pile(60,BASE,46*grow,30*grow,22+Math.round(14*beyond)),
crown(60,BASE-30*grow-1,.88));
if(detail==='full')parts.push(gem(34,BASE-9,4.4,'#E33E5A'),
gem(88,BASE-11,4.4,'#2E9BE6'),gem(60,BASE-7,4,'#27B463'),
gem(47,BASE-20,3.6,'#9B59D0'),gem(75,BASE-21,3.6,'#E33E5A'));break;}
parts.push(sparkles(tier===0?0:Math.round(2+tier*.8+p*3+beyond*6),
[0,28,34,42,42,46,50,50][tier]));
const lg=(id,a,b,c)=>`<linearGradient id="${uid}${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/>${b?`<stop offset=".55" stop-color="${b}"/>`:''}<stop offset="1" stop-color="${c}"/></linearGradient>`;
return `<svg class="sheru-treasure-svg" viewBox="0 0 120 90" width="${size}" height="${Math.round(size*.75)}" role="img" aria-label="${esc(DHON+': '+WT[tier].bn+' ('+w+')')}"><defs>${lg('g','#FFE98A','#F6C445','#DE9A12')}${lg('d','#F2B93B',0,'#B97E10')}${tier===7?`<radialGradient id="${uid}h"><stop offset="0" stop-color="rgba(255,214,90,.55)"/><stop offset="1" stop-color="rgba(255,214,90,0)"/></radialGradient>`:''}</defs>${parts.join('')}</svg>`;}
const actionsFor=(evt)=>{
if(!evt||typeof evt!=='object')return[];
const actor=evt.actorId!=null?evt.actorId:evt.seatId,out=[],seen={},
act=(k,e)=>{if(k==null||k===''||!isEmo(e))return;
const id=String(k)+'|'+e;if(seen[id])return;seen[id]=1;
out.push({key:k,emotion:e});},
drawRecv=(kind,count)=>kind==='wild4'||(kind!=='draw2'&&count>=4)
?'plus4-recv':'plus2-recv';
switch(evt.type){
case'played':act(actor,CARD[evt.card&&evt.card.kind]);break;
case'skipped':act(actor,'skip-recv');break;
case'reversed':act(actor,'reverse-play');
(Array.isArray(evt.victimIds)?evt.victimIds:[]).forEach(v=>{
if(String(v)!==String(actor))act(v,'reverse-recv');});break;
case'pending':act(actor,drawRecv(evt.kind,evt.total));break;
case'took_pending':case'final_draw':
act(actor,drawRecv(evt.kind,evt.count));break;
case'color_chosen':act(evt.victimId,'wild-recv');break;
case'uno_called':act(actor,'uno');break;
case'uno_caught':case'uno_penalty':case'timeout':
case'uno_suspect':case'finish_blocked':case'first_play_penalty':
act(actor,'sad');break;
case'player_finished':
if(evt.rank===1)act(actor,'win-hero');
else if(evt.rank===2)act(actor,'win');break;
case'round_end':{const w=evt.winnerSeatId,
winIds=Array.isArray(evt.winnerSeatIds)?evt.winnerSeatIds:[];
if(w!=null&&w!==''){act(w,'win-hero');
winIds.forEach(v=>{if(String(v)!==String(w))act(v,'win');});
(Array.isArray(evt.loserSeatIds)?evt.loserSeatIds:[]).forEach(v=>{
if(String(v)!==String(w)&&
!winIds.some(x=>String(x)===String(v)))act(v,'lose');});}break;}
case'win':act(actor,'win');break;
case'lose':act(actor,'lose');break;
case'turn':if(evt.prevSeatId!=null&&String(evt.prevSeatId)!==String(actor))
out.push({key:evt.prevSeatId,baseline:'idle'});
if(actor!=null&&actor!=='')out.push({key:actor,baseline:'turn'});break;
default:break;}
return out;}
let pets={},pOrder=[],redMo=false,inited=false,popWired=false,
snap={roomKey:null,seen:false,turnId:undefined,wins:{},status:null};
let armedRoom=null,heroKey=null,prevPendingKind=null,prevPendingDraw=0;
const aState={},lastLocalUno={},animKeys=new Set(),
popTimers=typeof WeakMap!=='undefined'?new WeakMap():null;
let seatCache={},layerCache={layer:null,count:undefined,squeezed:undefined};
const pet=(key)=>{const k=String(key);let p=pets[k];
if(!p){p=pets[k]={emotion:'idle',baseline:'idle',prio:0,until:0,timer:null,
queue:[],wins:0,lastEmotion:'',lastAt:0,grewAt:0};pOrder.push(k);
while(pOrder.length>MAX_KEYS){const old=pOrder.shift();
if(pets[old]&&pets[old].timer)clearTimeout(pets[old].timer);delete pets[old];}}
return p;}
const still=()=>redMo||(global&&global.__unoDegradeStage>=2);
const preload=(e)=>{try{if(!isEmo(e))return;
const src=eAsset(e);
if(aState[src]||typeof Image==='undefined')return;
aState[src]='loading';const img=new Image();
img.onload=()=>aState[src]='ok';img.onerror=()=>aState[src]='fail';
img.src=src;}catch(_){}}
const srcFor=e=>aState[eAsset(e)]==='fail'&&e!=='idle'
?eAsset('idle'):eAsset(e);
const petRoot=(el)=>{try{let n=el;
if(n&&n.closest){const r=n.closest('[data-sheru-key]');if(r)return r;}
while(n){if(n.getAttribute&&n.getAttribute('data-sheru-key')!=null)return n;
n=n.parentNode||n.parentElement;}}catch(_){}return null;}
const imgLoad=(img)=>{try{if(!img)return;
const src=img.getAttribute?img.getAttribute('src')||'':img.src||'';
if(src)aState[src]='ok';
if(img.style)img.style.display='';
const root=petRoot(img);
if(root&&root.classList){root.classList.add('sheru-loaded');
root.classList.remove('sheru-error');}}catch(_){}}
// Single error path: delegated capture listener in init() only
// (no inline onerror; running twice would hide the idle fallback).
const imgError=(img)=>{try{if(!img||!img.getAttribute)return;
const src=img.getAttribute('src')||'';if(src)aState[src]='fail';
const root=petRoot(img);
if(!/sheru-idle\.webp$/.test(src)){
if(root&&root.classList){root.classList.remove('sheru-loaded');
root.classList.remove('sheru-error');}
if(img.style)img.style.display='';
img.src=eAsset('idle');return;}
// Idle failed: hide IMG only; .sheru-error re-shows lion fallback.
if(img.style)img.style.display='none';
if(root&&root.classList){root.classList.remove('sheru-loaded');
root.classList.add('sheru-error');}}catch(_){}}
const tHtml=(wins,size)=>{const w=cw(wins),t=wTier(w),
px=size==='profile'?160:size==='leaderboard'?48:32,next=nextAt(w);
let label=DHON+': '+t.bn+' \u00B7 '+w+' '+JOY;
if(size==='profile'&&next!=null)label+=' \u00B7 '+
'\u09AA\u09B0\u09C7\u09B0 \u09A7\u09BE\u09AA: '+
WT[t.index+1].bn+' ('+next+' '+JOY+')';
return `<span class="sheru-treasure sheru-treasure-doorstep sheru-treasure-${t.id}" title="${esc(label)}">${treasureSVG(w,{size:px})}${size==='profile'?`<span class="sheru-treasure-label">${esc(label)}</span>`:''}</span>`;}
// Sheru's house (owner 2026-12-09; art = scratch assets/sheru-house.svg
// inlined, title/desc/role stripped per house-15 a11y): royal den,
// warm doorway glow framing his silhouette, violet/gold to match the
// Sunset board. Inline SVG only (no asset weight); gradient ids are
// per-instance unique like treasureSVG. Decoration only: aria-hidden;
// doorway light state is a root class derived from emotion in paint()
// (lightCls below), emerge is a transient root class — CSS animates.
const LIGHT={win:'celebrate','win-hero':'celebrate',uno:'pulse',
'plus4-recv':'dim',sad:'dim',lose:'dim'},
lightCls=e=>'sheru-light-'+(LIGHT[e]||'warm');
const houseHtml=()=>{const uid='sh'+(++uidN);
return `<span class="sheru-house" aria-hidden="true"><svg class="sheru-house-svg" viewBox="0 0 120 120" aria-hidden="true" focusable="false"><defs>`+
`<linearGradient id="${uid}roof" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a21caf"/><stop offset=".55" stop-color="#6d28d9"/><stop offset="1" stop-color="#4c1d95"/></linearGradient>`+
`<linearGradient id="${uid}wall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fde68a"/><stop offset=".55" stop-color="#f59e0b"/><stop offset="1" stop-color="#b45309"/></linearGradient>`+
`<linearGradient id="${uid}gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fef08a"/><stop offset=".5" stop-color="#facc15"/><stop offset="1" stop-color="#ca8a04"/></linearGradient>`+
`<radialGradient id="${uid}glow" cx=".5" cy=".72" r=".72"><stop offset="0" stop-color="#fff7cc"/><stop offset=".45" stop-color="#fbbf24"/><stop offset="1" stop-color="#ea580c"/></radialGradient>`+
`<radialGradient id="${uid}halo" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fbbf24" stop-opacity=".55"/><stop offset="1" stop-color="#fbbf24" stop-opacity="0"/></radialGradient></defs>`+
`<g class="sh-tail" stroke="#92400e" stroke-width="2.2" stroke-linejoin="round">`+
`<path d="M38.1 96.9 C36.9 96.3 33.1 94.4 30.9 93.5 C28.6 92.6 26.4 92.4 24.6 91.5 C22.7 90.6 21.0 89.7 19.8 88.3 C18.5 87.0 17.8 85.3 17.3 83.5 C16.7 81.8 16.4 79.8 16.6 77.9 C16.7 76.0 18.1 73.6 18.1 71.9 C18.0 70.3 17.2 68.5 16.2 68.2 C15.2 67.9 13.1 68.6 11.9 70.1 C10.8 71.5 9.8 74.5 9.4 77.1 C9.1 79.7 9.1 82.7 9.7 85.5 C10.4 88.2 11.5 91.3 13.2 93.7 C15.0 96.0 17.8 98.0 20.4 99.5 C23.1 101.0 26.2 102.4 29.1 102.5 C32.0 102.6 36.4 100.5 37.9 100.1 Z" fill="#fef6e0"/>`+
`<path d="M14.5 71.5 C7.5 69 5.3 62 8 56 C9.5 60 11.8 60.2 13.2 55 C18 59.8 19.8 66.5 17.3 70.8 C16.4 72 15.3 72.2 14.5 71.5 Z" fill="url(#${uid}gold)"/>`+
`<path d="M13.2 68.8 C11.4 66 11.4 62.6 13.1 60 C14.8 62.6 15.1 66 14.1 68.8 Z" fill="#b45309" stroke="none" opacity=".45"/></g>`+
`<circle class="sh-halo sheru-door-glow" cx="60" cy="64" r="52" fill="url(#${uid}halo)"/>`+
`<ellipse cx="60" cy="110" rx="42" ry="6" fill="#2e1065" opacity=".45"/>`+
`<rect x="22" y="100" width="76" height="8" rx="4" fill="#4c1d95"/>`+
`<rect x="28" y="94" width="64" height="8" rx="4" fill="url(#${uid}gold)"/>`+
`<path d="M30 96 L34 52 Q60 44 86 52 L90 96 Z" fill="url(#${uid}wall)"/>`+
`<rect x="31" y="56" width="7" height="38" rx="3.5" fill="#92400e" opacity=".55"/>`+
`<rect x="82" y="56" width="7" height="38" rx="3.5" fill="#92400e" opacity=".55"/>`+
`<circle class="sheru-house-lamp" cx="41" cy="72" r="5.5" fill="url(#${uid}glow)" stroke="#7c2d12" stroke-width="2.5"/>`+
`<circle class="sheru-house-lamp" cx="79" cy="72" r="5.5" fill="url(#${uid}glow)" stroke="#7c2d12" stroke-width="2.5"/>`+
`<path d="M46 96 L46 70 Q46 54 60 54 Q74 54 74 70 L74 96 Z" fill="#2e1065"/>`+
`<path class="sh-door-glow sheru-doorway" d="M50 96 L50 71 Q50 58.5 60 58.5 Q70 58.5 70 71 L70 96 Z" fill="url(#${uid}glow)"/>`+
`<path d="M50 96 L70 96 L76 104 L44 104 Z" fill="#fbbf24" opacity=".5"/>`+
`<path d="M34 55 Q60 66 86 55" fill="none" stroke="#fde047" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="0.1 6"/>`+
`<path d="M14 54 Q60 16 106 54 Q60 42 14 54 Z" fill="url(#${uid}roof)"/>`+
`<path d="M14 54 Q60 42 106 54" fill="none" stroke="url(#${uid}gold)" stroke-width="4.5" stroke-linecap="round"/>`+
`<circle cx="60" cy="47" r="10" fill="#4c1d95" stroke="url(#${uid}gold)" stroke-width="3"/>`+
`<g fill="#facc15"><ellipse cx="60" cy="50.5" rx="4.4" ry="3.6"/><circle cx="53.8" cy="45.8" r="2"/><circle cx="57.6" cy="43.4" r="2.1"/><circle cx="62.4" cy="43.4" r="2.1"/><circle cx="66.2" cy="45.8" r="2"/></g>`+
`<g transform="translate(0 9)"><path d="M49 24 L53 14 L57.5 20 L60 11 L62.5 20 L67 14 L71 24 Q60 27.5 49 24 Z" fill="url(#${uid}gold)" stroke="#92400e" stroke-width="1.6" stroke-linejoin="round"/><circle cx="60" cy="21.5" r="2.2" fill="#db2777"/></g>`+
`</svg></span>`;}
const petHtml=(playerId,wins,size)=>{try{
const sz=szClass(size),key=playerId==null?'':String(playerId),
priv=playerId==null&&wins==null,p=key?pet(key):null;
if(p&&wins!=null)p.wins=cw(wins);
const w=wins!=null?cw(wins):p?p.wins:0,
emotion=p?p.emotion:'idle',t=wTier(w),
grew=p&&Date.now()-p.grewAt<GROW_MS;
// Guarded pre-builds (house-15): failure = pet without house/treasure.
// No house on private profile (wealth leak) or leaderboard mini.
let house='',treasure='';
try{if(!priv&&key&&sz!=='leaderboard')house=houseHtml();}catch(_){house='';}
try{if(!priv)treasure=tHtml(w,sz);}catch(_){treasure='';}
const breathe=sz!=='leaderboard'&&(emotion==='idle'||emotion==='turn')&&
!lifePaused()?' sheru-life-breathe':'';
return `<span class="sheru sheru-pet sheru-${sz}${sz==='leaderboard'?' sheru-mini':''} wealth-${t.index} ${emoCls(emotion)} ${lightCls(emotion)}${breathe}${still()?' sheru-still':''}${grew?' wealth-grow':''}" data-sheru-key="${esc(key)}" data-emotion="${emotion}"${priv?'':` data-wealth="${t.id}" data-wealth-tier="${t.index}"`} style="--sheru-life-phase:${lifePhase(key||sz)}" role="img" aria-label="${SHERU}">${house}<span class="sheru-fallback" aria-hidden="true">\uD83E\uDD81</span><span class="sheru-body"><img class="sheru-img" src="${srcFor(emotion)}" alt="" aria-hidden="true" decoding="async" onload="window.Sheru&&Sheru._imgLoad(this)"></span>${treasure}<span class="sheru-sparkles" aria-hidden="true"><i></i><i></i><i></i></span></span>`;
}catch(_){return'';}}
const nodes=(key)=>{try{
if(typeof document==='undefined'||!document.querySelectorAll)return[];
return[...document.querySelectorAll('[data-sheru-key]')]
.filter(n=>n.getAttribute('data-sheru-key')===String(key));
}catch(_){return[];}}
const swapCls=(node,prefix,next)=>{if(!node.classList)return;
[...node.classList].filter(c=>c.startsWith(prefix)&&
(prefix!=='wealth-'||/\d/.test(c[7])))
.forEach(c=>node.classList.remove(c));
if(next)next.split(' ').forEach(c=>node.classList.add(c));}
const endPop=(node,key)=>{try{
if(node&&node.classList)node.classList.remove('sheru-pop');
if(popTimers&&node&&popTimers.has(node)){
clearTimeout(popTimers.get(node));popTimers.delete(node);}
const k=key!=null?String(key)
:node&&node.getAttribute?node.getAttribute('data-sheru-key'):null;
if(k!=null)animKeys.delete(String(k));}catch(_){}}
const schedulePopEnd=(node,key)=>{try{
if(popTimers&&popTimers.has(node))clearTimeout(popTimers.get(node));
const t=setTimeout(()=>endPop(node,key),POP_MS);
if(t&&t.unref)t.unref();
if(popTimers)popTimers.set(node,t);}catch(_){}}
const onAnimEnd=(ev)=>{try{const t=ev&&ev.target;if(!t)return;
const name=ev.animationName||'';
if(name&&!/^sheru-(pop|droop|hop)$/.test(name))return;
const root=petRoot(t)||
(t.classList&&t.classList.contains('sheru-pop')?t:null);
if(root)endPop(root);}catch(_){}}
const ensurePopCleanup=()=>{try{if(popWired)return;
if(typeof document==='undefined'||!document.addEventListener)return;
document.addEventListener('animationend',onAnimEnd,true);
popWired=true;}catch(_){}}
// Idle life: ambient only, never fights emotions (see header).
const LIFE_CYCLE=['sway','look','door','look','stretch','sway','door'],
LIFE_MS={sway:1800,look:1600,stretch:2100,door:2400};
let lifeTimer=null;
const lifePaused=()=>still()||(global&&global.__unoDegradeStage>=1)||
(typeof document!=='undefined'&&document.hidden);
const lifeEligible=p=>!!p&&!p.timer&&(p.emotion==='idle'||p.emotion==='turn');
const stripLife=(node,keepBreathe)=>{if(!node||!node.classList)return;
['sway','look','stretch','door'].forEach(c=>
node.classList.remove('sheru-life-'+c));
if(!keepBreathe)node.classList.remove('sheru-life-breathe');};
const lifePhase=key=>{let h=2166136261;const k=String(key);
for(let i=0;i<k.length;i++){h^=k.charCodeAt(i);h=Math.imul(h,16777619);}
h^=h>>>13;h=Math.imul(h,2246822519);h^=h>>>16;
return (-((h>>>0)%360)/100).toFixed(2)+'s';};
const lifeTick=()=>{try{
if(typeof document==='undefined'||!document.querySelectorAll)return;
const all=[...document.querySelectorAll('[data-sheru-key]')];
if(lifePaused()){all.forEach(n=>stripLife(n,false));return;}
const now=Date.now(),byKey={};
all.forEach(n=>{const k=n.getAttribute('data-sheru-key');
if(k==null||k===''||(n.classList&&
n.classList.contains('sheru-leaderboard')))return;
(byKey[k]=byKey[k]||[]).push(n);});
Object.keys(byKey).forEach(k=>{const p=pets[k],ns=byKey[k];
if(!lifeEligible(p)){ns.forEach(n=>stripLife(n,false));
if(p){p.life=null;p.lifeNext=0;}return;}
ns.forEach(n=>{if(n.classList)n.classList.add('sheru-life-breathe');});
if(p.life&&now>=p.lifeUntil){p.life=null;
ns.forEach(n=>stripLife(n,true));
p.lifeNext=now+3200+Math.random()*5200;return;}
if(p.life)return;
if(!p.lifeNext){p.lifeNext=now+600+Math.random()*4200;
if(p.lifeIdx==null)p.lifeIdx=Math.floor(Math.random()*LIFE_CYCLE.length);
return;}
if(now<p.lifeNext)return;
p.lifeIdx=((p.lifeIdx||0)+1)%LIFE_CYCLE.length;
p.life=LIFE_CYCLE[p.lifeIdx];
p.lifeUntil=now+(LIFE_MS[p.life]||1800);
ns.forEach(n=>{stripLife(n,true);
if(n.classList)n.classList.add('sheru-life-'+p.life);});});
}catch(_){}};
const ensureLifeTimer=()=>{try{if(lifeTimer)return;
if(typeof document==='undefined'||typeof setInterval==='undefined')return;
lifeTimer=setInterval(lifeTick,700);
if(lifeTimer&&lifeTimer.unref)lifeTimer.unref();}catch(_){}};
const paint=(key)=>{try{const p=pets[String(key)];if(!p)return;
const k=String(key);
if(!lifeEligible(p)||lifePaused()){p.life=null;p.lifeNext=0;}
nodes(key).forEach(node=>{node.setAttribute('data-emotion',p.emotion);
swapCls(node,'emo-',emoCls(p.emotion));
swapCls(node,'sheru-light-',lightCls(p.emotion));
if(lifeEligible(p)&&!lifePaused()&&
!(node.classList&&node.classList.contains('sheru-leaderboard'))){
if(node.classList)node.classList.add('sheru-life-breathe');}
else{stripLife(node,false);}
if(node.classList)node.classList.toggle('sheru-still',still());
const img=node.querySelector?node.querySelector('.sheru-img'):null;
if(img&&img.getAttribute('src')!==srcFor(p.emotion)){
img.style.display='';
if(node.classList){node.classList.remove('sheru-loaded');
node.classList.remove('sheru-error');}
img.src=srcFor(p.emotion);
if(node.classList){
if(!still()&&(animKeys.has(k)||animKeys.size<MAX_ANIM)){
animKeys.add(k);
node.classList.remove('sheru-pop');
void node.offsetWidth;node.classList.add('sheru-pop');
schedulePopEnd(node,k);
}else{
// Max-2 guard / still: art swaps statically, no pop.
node.classList.remove('sheru-pop');
if(still())animKeys.delete(k);}}}});
}catch(_){}}
const show=(key,p,emotion,duration,prio)=>{
if(p.timer){clearTimeout(p.timer);p.timer=null;}
p.emotion=emotion;p.prio=prio;p.until=Date.now()+duration;
p.lastEmotion=emotion;p.lastAt=Date.now();
preload(emotion);paint(key);
p.timer=setTimeout(()=>advance(key),duration);
if(p.timer&&p.timer.unref)p.timer.unref();}
const advance=(key)=>{const p=pets[String(key)];if(!p)return;
if(p.timer){clearTimeout(p.timer);p.timer=null;}
const next=p.queue.shift();
if(next)return show(key,p,next.emotion,next.duration,next.prio);
p.emotion=p.baseline;p.prio=prioOf(p.baseline);p.until=0;paint(key);}
const setEmotion=(playerId,emotion,opts={})=>{try{
if(playerId==null||playerId===''||!isEmo(emotion))return false;
const key=String(playerId),p=pet(key),now=Date.now();
if(emotion==='turn'||emotion==='idle'){p.baseline=emotion;
if(opts.force){p.queue.length=0;advance(key);return true;}
if(!p.timer){p.emotion=emotion;p.prio=prioOf(emotion);paint(key);}
return true;}
if(!opts.force&&p.emotion===emotion&&now-p.lastAt<DEDUPE)return false;
const prio=opts.priority!=null?Number(opts.priority):prioOf(emotion),
duration=opts.duration!=null?Math.max(0,Number(opts.duration)||0)
:holdMs(emotion),busy=!!p.timer&&now<p.until;
if(busy&&!opts.force&&prio<p.prio){
const item={emotion,duration,prio};
if(p.queue.length<MAX_QUEUE){p.queue.push(item);return true;}
let weakest=0;
for(let i=1;i<p.queue.length;i++)
if(p.queue[i].prio<p.queue[weakest].prio)weakest=i;
if(prio>p.queue[weakest].prio){p.queue[weakest]=item;return true;}
return false;}
show(key,p,emotion,duration,prio);return true;}catch(_){return false;}}
const setBase=(id,b)=>setEmotion(id,b==='turn'?'turn':'idle');
const setTurn=(seatId)=>{try{
Object.keys(pets).forEach(k=>setBase(k,
seatId!=null&&k===String(seatId)?'turn':'idle'));
if(seatId!=null&&seatId!=='')setBase(seatId,'turn');}catch(_){}}
const noteLocalUno=(seatId)=>{try{
if(seatId==null||seatId==='')return false;
lastLocalUno[String(seatId)]=Date.now();
return setEmotion(seatId,'uno');}catch(_){return false;}}
// Enrich a raw server event from the snapshot msg (clone; raw event is
// never mutated). Victims/winners/losers are derived here, never from
// `played` alone: boundary power plays emit no victim event, so they
// celebrate the actor with no phantom victim (final_draw excepted).
const enrichEvent=(evt,msg)=>{
const e={...evt},
seats=Array.isArray(msg.seats)?msg.seats
:msg.state&&Array.isArray(msg.state.seats)?msg.state.seats:[],
batch=Array.isArray(msg.events)?msg.events:[],
game=msg.game||{},dir=game.direction<0?-1:1,
idOf=x=>x==null?null:x.id!=null?x.id:x.seatId,
ids=seats.map(idOf).filter(id=>id!=null&&id!==''),
played=batch.find(b=>b&&b.type==='played')||null,
finishOrder=Array.isArray(game.finishOrder)?game.finishOrder
:Array.isArray(msg.lastRound&&msg.lastRound.finishOrder)
?msg.lastRound.finishOrder:[],
finished=id=>finishOrder.some(x=>String(x)===String(id))||
seats.some(x=>String(idOf(x))===String(id)&&x.rank!=null),
currentId=(()=>{const cur=seats.find(x=>x&&(x.isCurrent||x.current));
return cur?idOf(cur):game.currentSeatId!=null?game.currentSeatId
:msg.currentSeatId!=null?msg.currentSeatId:null;})(),
stepFrom=(fromId,step)=>{const i=ids.findIndex(
id=>String(id)===String(fromId));if(i<0||ids.length<2)return null;
let j=i;for(let n=0;n<ids.length;n++){
j=((j+step)%ids.length+ids.length)%ids.length;
if(String(ids[j])!==String(fromId)&&!finished(ids[j]))return ids[j];}
return null;};
switch(e.type){
case'color_chosen':{delete e.victimId;
// Plain wild only: wild4 victim is covered by pending, firstColor has
// no played in batch, round-ending wild belongs to win/lose.
const actor=played?played.seatId:e.seatId;
if(played&&played.card&&played.card.kind==='wild'&&
!batch.some(b=>b&&b.type==='round_end')){
const v=currentId!=null&&String(currentId)!==String(actor)
?currentId:stepFrom(actor,dir);
if(v!=null&&String(v)!==String(actor))e.victimId=v;}
break;}
case'reversed':{if(e.seatId==null&&played)e.seatId=played.seatId;
if(!Array.isArray(e.victimIds)){
// All other active seats glance; ordered from the seat the new
// direction reaches first. 2P: the other seat (effectively skipped,
// reverse-recv only, no skip-recv on top).
const start=stepFrom(e.seatId,dir),ordered=[];
if(start!=null){let cur=start;
for(let n=0;n<ids.length;n++){ordered.push(cur);
cur=stepFrom(cur,dir);if(cur==null||
String(cur)===String(start)||String(cur)===String(e.seatId))break;}}
e.victimIds=(ordered.length?ordered:ids).filter(id=>
String(id)!==String(e.seatId)&&!finished(id));}
break;}
case'took_pending':
if(!e.kind)e.kind=prevPendingKind&&prevPendingDraw===e.count
?prevPendingKind:e.count>=4?'wild4':'draw2';
break;
case'round_end':{const lr=msg.lastRound||{},
w=e.winnerSeatId!=null?e.winnerSeatId:lr.winnerSeatId;
e.winnerSeatId=w;
if(w==null||w===''){e.winnerSeatIds=[];e.loserSeatIds=[];break;}
const winner=seats.find(x=>String(idOf(x))===String(w)),
rank2=e.winner2SeatId!=null?e.winner2SeatId
:lr.winner2SeatId!=null?lr.winner2SeatId
:Array.isArray(e.finishOrder)&&e.finishOrder.length>1
?e.finishOrder[1]:finishOrder.length>1?finishOrder[1]:null,
secondary=[];
const addWin=id=>{if(id!=null&&id!==''&&String(id)!==String(w)&&
!secondary.some(x=>String(x)===String(id)))secondary.push(id);};
addWin(rank2);
if(winner&&winner.team!=null)seats.forEach(x=>{
if(x.team===winner.team)addWin(idOf(x));});
e.winnerSeatIds=secondary;
const pool=ids.length?ids:e.breakdown?Object.keys(e.breakdown):[];
e.loserSeatIds=pool.filter(id=>String(id)!==String(w)&&
!secondary.some(x=>String(x)===String(id)));
break;}
default:break;}
return e;}
const roomKeyOf=msg=>{const room=msg&&(msg.room||
(msg.state&&msg.state.room))||{};
return room.code!=null?String(room.code)
:room.id!=null?String(room.id):null;}
const onEvent=(evt,msg)=>{try{
if(!evt||typeof evt!=='object')return[];
// Opening-flip first_* emotions are suppressed by design (they ride
// the stale first snapshot of a round).
if(/^first_/.test(evt.type||''))return[];
let e=evt;
if(msg&&typeof msg==='object'){
const rk=roomKeyOf(msg);
// Stale suppression: events ride every snapshot, so a join/reload
// replays the last action. Until onSnapshot arms this room, drop.
if(rk!=null&&rk!==armedRoom)return[];
e=enrichEvent(evt,msg);}
if(e.type==='uno_called'){
const actor=e.actorId!=null?e.actorId:e.seatId,
stamp=actor!=null?lastLocalUno[String(actor)]:null;
if(stamp!=null){delete lastLocalUno[String(actor)];
if(Date.now()-stamp<1500)return[];}}
const actions=actionsFor(e);
actions.forEach(a=>a.baseline?setBase(a.key,a.baseline)
:setEmotion(a.key,a.emotion));return actions;}catch(_){return[];}}
const sparkle=(key)=>{pet(key).grewAt=Date.now();
nodes(key).forEach(node=>{if(!node.classList)return;
node.classList.remove('wealth-grow');void node.offsetWidth;
node.classList.add('wealth-grow');
setTimeout(()=>node.classList.remove('wealth-grow'),GROW_MS);});}
// Wealth paint for ONE node: class/attrs/treasure only, emotion
// untouched. updateWins paints every node for a key; syncSeats
// paints just its seat node when that seat's wins change.
const paintWealth=(node,wins)=>{
const w=cw(wins),t=wTier(w);
node.setAttribute('data-wealth',t.id);
node.setAttribute('data-wealth-tier',String(t.index));
swapCls(node,'wealth-','wealth-'+t.index);
const old=node.querySelector?node.querySelector('.sheru-treasure'):null,
size=node.classList&&node.classList.contains('sheru-profile')?'profile'
:node.classList&&node.classList.contains('sheru-leaderboard')
?'leaderboard':'seat',html=tHtml(w,size);
if(old&&old.outerHTML!=null)old.outerHTML=html;
else if(node.insertAdjacentHTML){
const sp=node.querySelector?node.querySelector('.sheru-sparkles'):null;
if(sp&&sp.insertAdjacentHTML)sp.insertAdjacentHTML('beforebegin',html);
else node.insertAdjacentHTML('beforeend',html);}
return t;}
const updateWins=(playerId,wins)=>{try{
if(playerId==null||playerId==='')return null;
const p=pet(playerId);p.wins=cw(wins);
const t=wTier(p.wins);
nodes(playerId).forEach(node=>paintWealth(node,p.wins));
return t;}catch(_){return null;}}
const onSnapshot=(msg)=>{
const r={first:false,suppressed:false,turnId:null,
turnChanged:false,grew:[]};
try{if(!msg||typeof msg!=='object')return r;
const seats=Array.isArray(msg.seats)?msg.seats
:msg.state&&Array.isArray(msg.state.seats)?msg.state.seats:[],
room=msg.room||(msg.state&&msg.state.room)||{},
roomKey=room.code!=null?String(room.code):room.id!=null?String(room.id):'';
r.first=!snap.seen||snap.roomKey!==roomKey;
r.suppressed=r.first;
if(r.first)snap.wins={};
snap.seen=true;snap.roomKey=roomKey;
// Arm AFTER this snapshot's handleEvents already ran (app.js order):
// its batch was suppressed as a possible stale replay; later batches
// for this room fire. Lobby disarms so a rejoin suppresses again.
if(room.status==='waiting'){armedRoom=null;heroKey=null;
prevPendingKind=null;prevPendingDraw=0;}
else if(roomKey)armedRoom=roomKey;
// Match/round start: every seat Sheru emerges from his house door.
// Repeated 'playing' snapshots never retrigger; nodes created after
// this point emerge from syncSeats instead (fresh + playing).
if(room.status==='playing'&&snap.status!=='playing')emergeSeats();
snap.status=room.status||null;
let turnId=null;const present={};
seats.forEach(s=>{if(!s)return;
const id=s.id!=null?s.id:s.seatId;
if(id==null||id==='')return;
const key=String(id);present[key]=true;
if((s.isCurrent||s.current)&&room.status!=='roundEnd')turnId=id;
const raw=s.wins!=null?s.wins:s.totalWins,
prev=Object.prototype.hasOwnProperty.call(snap.wins,key)
?snap.wins[key]:undefined;
if(raw==null){snap.wins[key]=null;return;}
const w=cw(raw);snap.wins[key]=w;pet(key).wins=w;
if(!r.first&&prev!=null&&w>prev){
const before=wTier(prev),t=updateWins(key,w);sparkle(key);
r.grew.push({key,from:prev,to:w,tier:t.id,tierIndex:t.index,
tierUp:t.index>before.index});}});
Object.keys(snap.wins).forEach(k=>{if(!present[k])delete snap.wins[k];});
if(turnId==null&&room.status!=='roundEnd'&&
msg.game&&msg.game.currentSeatId!=null)
turnId=msg.game.currentSeatId;
if(turnId==null&&room.status!=='roundEnd'&&
msg.currentSeatId!=null)turnId=msg.currentSeatId;
r.turnId=turnId;
if(r.first||String(turnId)!==String(snap.turnId)){
r.turnChanged=!r.first&&String(turnId)!==String(snap.turnId);
snap.turnId=turnId;setTurn(turnId);}
// Round-end strip: petHtml keys by winner seatId, so ensure that pet
// shows win-hero even when round_end was stale-suppressed (rejoin).
// Once per room|round|winner; rank2/teammate settle on plain win.
const lr=msg.lastRound;
if(lr&&!lr.draw&&lr.winnerSeatId!=null&&
(room.status==='roundEnd'||room.status==null)){
const hk=roomKey+'|'+(room.roundNo!=null?room.roundNo:'')+
'|'+lr.winnerSeatId;
if(hk!==heroKey){heroKey=hk;
if(curEmo(lr.winnerSeatId)!=='win-hero')
setEmotion(lr.winnerSeatId,'win-hero');
const winner=seats.find(x=>String(x.id!=null?x.id:x.seatId)===
String(lr.winnerSeatId)),secondary=[];
if(lr.winner2SeatId!=null)secondary.push(lr.winner2SeatId);
if(winner&&winner.team!=null)seats.forEach(x=>{
if(x.team===winner.team)secondary.push(x.id!=null?x.id:x.seatId);});
secondary.forEach(id=>{if(id!=null&&
String(id)!==String(lr.winnerSeatId)&&
curEmo(id)!=='win'&&curEmo(id)!=='win-hero')
setEmotion(id,'win');});}}
// Store for took_pending kind enrichment: during the NEXT snapshot's
// handleEvents these still describe the snapshot before it.
prevPendingKind=msg.game?msg.game.pendingKind||null:null;
prevPendingDraw=msg.game?msg.game.pendingDraw||0:0;
return r;}catch(_){return r;}}
const ZONES=['bottom-left','bottom-right','bottom-centre',
'top-left','top-right','top-centre','side-left','side-right'];
const layerEl=()=>{try{
return typeof document!=='undefined'&&document.getElementById
?document.getElementById('sheru-layer'):null;}catch(_){return null;}}
const kidsOf=(layer)=>{try{return layer.children?[...layer.children]
:[...(layer.childNodes||[])].filter(n=>!n.nodeType||n.nodeType===1);}
catch(_){return[];}}
const removeNode=(n)=>{try{if(n.remove)n.remove();
else if(n.parentNode)n.parentNode.removeChild(n);}catch(_){}}
const EMERGE_MS=1000,
emergeTimers=typeof WeakMap!=='undefined'?new WeakMap():null;
const emergeNode=(node)=>{try{
if(!node||!node.classList||still())return false;
if(emergeTimers&&emergeTimers.has(node))
clearTimeout(emergeTimers.get(node));
node.classList.remove('sheru-emerge');void node.offsetWidth;
node.classList.add('sheru-emerge');
const t=setTimeout(()=>{try{node.classList.remove('sheru-emerge');
if(emergeTimers)emergeTimers.delete(node);}catch(_){}},EMERGE_MS);
if(t&&t.unref)t.unref();
if(emergeTimers)emergeTimers.set(node,t);return true;}catch(_){return false;}}
const emergeSeats=()=>{try{const layer=layerEl();if(!layer)return 0;
let n=0;kidsOf(layer).forEach(node=>{if(emergeNode(node))n++;});
return n;}catch(_){return 0;}}
const setShrink=(layer,on)=>{try{if(!layer.style)return;
if(on){if(layer.style.setProperty)
layer.style.setProperty('--sheru-shrink','4px');
else layer.style['--sheru-shrink']='4px';}
else if(layer.style.removeProperty)
layer.style.removeProperty('--sheru-shrink');
else delete layer.style['--sheru-shrink'];}catch(_){}}
const stripLayer=(layer)=>{try{if(layer.classList)
for(let i=2;i<=12;i++)layer.classList.remove('ring-n'+i);
setShrink(layer,false);}catch(_){}}
const seatNode=(key,wins)=>{try{
const host=document.createElement('div');
// null wins = bot/unknown seat: force 0, never inherit the retained
// pet wins of a previous human occupant of this seatId.
host.innerHTML=petHtml(key,wins==null?0:wins,'seat');
return host.firstElementChild||
(host.children&&host.children[0])||host.firstChild||null;
}catch(_){return null;}}
// Placement/state syncSeats owns, write-on-change. Emotion belongs
// to paint; wins are synced in syncSeats itself (below).
const stampSeat=(node,key,e,fresh)=>{
const c=fresh?{}:(seatCache[key]||{});
if(fresh&&node.classList){node.classList.remove('sheru-dimmed');
node.classList.remove('sheru-bot');swapCls(node,'sheru-side-',null);}
const zone=ZONES.includes(e.zone)?e.zone:null;
if(c.zone!==zone){swapCls(node,'sheru-zone-',
zone?'sheru-zone-'+zone:null);c.zone=zone;}
const me=!!e.isYou,dim=!!e.dimmed;
if(c.isYou!==me){if(node.classList)
node.classList.toggle('sheru-me',me);c.isYou=me;}
if(c.dimmed!==dim){if(node.classList)
node.classList.toggle('sheru-dim',dim);c.dimmed=dim;}
const left=e.leftPct==null?NaN:Number(e.leftPct),
top=e.topPct==null?NaN:Number(e.topPct);
if(isFinite(left)&&c.left!==left){
if(node.style)node.style.left=left+'%';c.left=left;}
if(isFinite(top)&&c.top!==top){
if(node.style)node.style.top=top+'%';c.top=top;}
seatCache[key]=c;}
const syncSeats=(ringSeats,fit)=>{try{
const layer=layerEl();if(!layer)return 0;
ensurePopCleanup();ensureLifeTimer();
if(layerCache.layer&&layerCache.layer!==layer){
seatCache={};
layerCache={layer,count:undefined,squeezed:undefined};}
else layerCache.layer=layer;
const list=Array.isArray(ringSeats)?ringSeats:[],
existing={};
kidsOf(layer).forEach(n=>{
const k=n.getAttribute?n.getAttribute('data-sheru-key'):null;
if(k==null||k===''||existing[String(k)])removeNode(n);
else existing[String(k)]=n;});
const seen={},ordered=[];
for(const e of list){
if(!e||e.seatId==null||e.seatId==='')continue;
const key=String(e.seatId);
if(seen[key])continue;seen[key]=true;
let node=existing[key],fresh=false,created=false;
if(node&&node.parentNode!==layer)node=null;
if(!node){node=seatNode(key,e.wins);
if(!node)continue;
layer.appendChild(node);fresh=true;created=true;delete seatCache[key];}
else if(!seatCache[key])fresh=true;
ordered.push(node);stampSeat(node,key,e,fresh);
// House guarantee: a seat node not built by petHtml (stale/other path)
// still gets its den, first in DOM so Sheru paints in front of it.
if(fresh&&node.querySelector&&!node.querySelector('.sheru-house')&&
node.insertAdjacentHTML){try{
node.insertAdjacentHTML('afterbegin',houseHtml());}catch(_){}}
if(created&&snap.status==='playing')emergeNode(node);
// Wins follow the CURRENT occupant: a seat turning bot (wins null)
// or changing human must not keep the previous tier (creation-only
// wins leaked tier4/tier1 onto bots). Write-on-change via the seat
// cache; paintWealth leaves emotion untouched.
const w=e.wins==null?0:cw(e.wins);
if(!created&&seatCache[key].wins!==w){
pet(key).wins=w;paintWealth(node,w);}
seatCache[key].wins=w;}
Object.keys(existing).forEach(k=>{if(!seen[k]){
removeNode(existing[k]);delete seatCache[k];animKeys.delete(k);}});
Object.keys(seatCache).forEach(k=>{
if(!seen[k])delete seatCache[k];});
const cur=kidsOf(layer);
if(cur.length!==ordered.length||cur.some((n,i)=>n!==ordered[i]))
ordered.forEach(n=>layer.appendChild(n));
const count=ordered.length?
(fit&&fit.count!=null?Math.floor(Number(fit.count)):ordered.length):0,
squeezed=ordered.length?!!(fit&&fit.squeezed):false;
if(layerCache.count!==count){
if(layer.classList){for(let i=2;i<=12;i++)
if(i!==count)layer.classList.remove('ring-n'+i);
if(count>=2&&count<=12)layer.classList.add('ring-n'+count);}
layerCache.count=count;}
if(layerCache.squeezed!==squeezed){
setShrink(layer,squeezed);layerCache.squeezed=squeezed;}
return ordered.length;}catch(_){return 0;}}
const clearSeats=()=>{try{
const layer=layerEl();seatCache={};
if(!layer){layerCache={layer:null,count:undefined,
squeezed:undefined};return 0;}
const kids=kidsOf(layer);
if(!kids.length&&layerCache.layer===layer&&
layerCache.count===0&&layerCache.squeezed===false)return 0;
kids.forEach(n=>{
const k=n.getAttribute?n.getAttribute('data-sheru-key'):null;
if(k!=null)animKeys.delete(String(k));removeNode(n);});
stripLayer(layer);
layerCache={layer,count:0,squeezed:false};
return 0;}catch(_){return 0;}}
const clearPet=(id)=>{try{const k=String(id);
if(pets[k]&&pets[k].timer)clearTimeout(pets[k].timer);
delete pets[k];delete lastLocalUno[k];animKeys.delete(k);
const i=pOrder.indexOf(k);
if(i>=0)pOrder.splice(i,1);}catch(_){}}
const resetAll=()=>{try{
Object.keys(pets).forEach(k=>{if(pets[k].timer)clearTimeout(pets[k].timer);});
pets={};pOrder=[];
for(const k in lastLocalUno)delete lastLocalUno[k];
animKeys.clear();
snap={roomKey:null,seen:false,turnId:undefined,wins:{},status:null};
armedRoom=null;heroKey=null;prevPendingKind=null;
prevPendingDraw=0;}catch(_){}}
const curEmo=id=>pets[String(id)]?pets[String(id)].emotion:'idle';
const init=(opts={})=>{try{
if(typeof document!=='undefined'&&document.addEventListener&&!inited){
document.addEventListener('error',ev=>{const t=ev&&ev.target;
if(t&&t.tagName==='IMG'&&/sheru-img/.test(t.className||''))imgError(t);},true);
document.addEventListener('load',ev=>{const t=ev&&ev.target;
if(t&&t.tagName==='IMG'&&/sheru-img/.test(t.className||''))imgLoad(t);},true);}
ensurePopCleanup();ensureLifeTimer();
if(global&&global.matchMedia){
const mq=global.matchMedia('(prefers-reduced-motion: reduce)');
redMo=!!(mq&&mq.matches);
if(!inited&&mq&&mq.addEventListener)
mq.addEventListener('change',ev=>{redMo=!!ev.matches;});}
preload('idle');preload('turn');
if(opts.preloadCommon){const load=()=>EMOS.slice(2,12).concat('uno').forEach(preload);if(global&&global.requestIdleCallback)global.requestIdleCallback(load,{timeout:4000});else setTimeout(load,1500);}
inited=true;return true;}catch(_){return false;}}
const Sheru={ASSET_BASE:AB,EMOTIONS:EMOS.slice(),PRIORITY:PRIO,
WEALTH_TIERS:WT,init,petHtml,houseHtml,
treasureHtml:(wins,size)=>tHtml(wins,szClass(size)),treasureSVG,
tierProgress:tProg,nextTierAt:nextAt,
setEmotion,setBaseline:setBase,setTurn,onEvent,onSnapshot,noteLocalUno,
syncSeats,clearSeats,updateWins,emergeSeats,
wealthTier:wTier,tierForWins:wTier,currentEmotion:curEmo,
preloadEmotion:preload,clearPet,
resetAll,_imgError:imgError,_imgLoad:imgLoad,_lifeTick:lifeTick,_pure:{clampWins:cw,isEmotion:isEmo,
priorityOf:prioOf,holdMs,emotionAsset:eAsset,sizeClass:szClass,
emoClasses:emoCls,emotionActionsForEvent:actionsFor}};
global.Sheru=Sheru;
if(typeof module!=='undefined'&&module.exports)module.exports=Sheru;
})(typeof window!=='undefined'?window:globalThis);

