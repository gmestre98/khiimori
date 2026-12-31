// The exported page's own stylesheet and script. The colours are the app's
// tokens (design/tokens.css), copied because the page can't load anything.

const LIGHT =
  'color-scheme:light;--ink:#16202a;--ink-2:#2c3742;--muted:#5b6670;--bg:#eef0ec;--surface:#f8f9f6;--surface-3:#dfe3e0;--line:#cdd3d0;--accent:#2a3a8f;--ok:#1e7a55;--ok-ink:#155c40;--ok-tint:#dcefe5;--warn:#9a3b1a;--night-ink:#4a3f78;--night-tint:#e3e0ec;--country-sn:#1e7a55;--country-gm:#b4542e;--country-mr:#b8860b;--country-1:#1e7a55;--country-2:#b4542e;--country-3:#b8860b;--country-4:#2f6e8f;--country-5:#7a4a8c;--country-6:#8f2f5a;--country-none:#8a949c'
const DARK =
  'color-scheme:dark;--ink:#e7ebee;--ink-2:#c9d0d6;--muted:#9aa6b1;--bg:#10161d;--surface:#161e27;--surface-3:#222d39;--line:#2a3540;--accent:#9aa9f0;--ok:#4cc193;--ok-ink:#5fd0a0;--ok-tint:#13332a;--warn:#f0a584;--night-ink:#c5bcf0;--night-tint:#2b2640;--country-sn:#4cc193;--country-gm:#e08a63;--country-mr:#e0b24a;--country-1:#4cc193;--country-2:#e08a63;--country-3:#e0b24a;--country-4:#7fc4e6;--country-5:#b9a2f0;--country-6:#ee8fb7;--country-none:#6c7883'

// The page follows the phone's light or dark mode; ticking #flip shows the other.
const THEME = `.page{${LIGHT}}#flip:checked~.page{${DARK}}html{background:#eef0ec}html:has(#flip:checked){background:#10161d}@media(prefers-color-scheme:dark){.page{${DARK}}#flip:checked~.page{${LIGHT}}html{background:#10161d}html:has(#flip:checked){background:#eef0ec}}`

// With all trips in the page (.all), only the list or the trip being read shows:
// the one the address points at or into. Browsers too old for that show the lot.
//
// #flip sits mid-screen, unseen: ticking it through its label focuses it, and
// anywhere near the edge the browser would scroll the page to show it.
export const PAGE_CSS = `${THEME}
*{box-sizing:border-box;min-width:0}
html{-webkit-text-size-adjust:100%;scroll-padding-top:80px}
body{margin:0}
.page{background:var(--bg);color:var(--ink);font:16px/1.5 'Public Sans',system-ui,sans-serif;min-height:100vh;overflow-wrap:anywhere}
.page>*{max-width:720px;margin-inline:auto}
#flip{position:fixed;top:50%;left:50%;opacity:0;pointer-events:none}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
a{color:var(--accent)}
h1,h2,h3,.date b,nav b,.diary p,article p{font-family:Newsreader,Georgia,serif;font-weight:500;letter-spacing:-.01em}
h1,h2,h3,p,ul,ol,figure{margin:0;padding:0}
ul,ol{list-style:none}
small{display:block;font-size:13px;line-height:18px;color:var(--muted)}
.text,.diary p,article p{white-space:pre-wrap}
.cover{height:270px;background:center/cover no-repeat;print-color-adjust:exact}
.top{padding:22px 20px 18px}
h1{font-size:40px;line-height:1.05}
.top p{margin-top:8px}.top .when{margin:0;color:var(--muted)}
.bar-top{position:sticky;top:0;z-index:2;display:flex;align-items:center;background:var(--bg);border-bottom:1px solid var(--line)}
nav{flex:1;display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;padding:6px 0 6px 12px}
nav::-webkit-scrollbar,.photos::-webkit-scrollbar{display:none}
nav a{flex:1 0 auto;min-width:48px;height:52px;padding:0 6px;border-radius:12px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--ink);text-decoration:none;font-size:12px;line-height:14px}
nav b{font-size:22px;line-height:24px}
nav .today{background:var(--ink);color:var(--bg)}
.theme,.back{flex:none;width:52px;height:52px;display:flex;align-items:center;justify-content:center;cursor:pointer}
.bar-top .theme{border-left:1px solid var(--line)}.bar-top .back{width:44px;border-right:1px solid var(--line);color:var(--ink)}
.theme svg,.back svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.8}.theme svg path{fill:currentColor}
#flip:focus-visible~.page .theme,a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.day{padding:32px 0 8px;display:flex;flex-direction:column;gap:18px}
.day>*{margin-inline:20px}
.day>header{display:flex;gap:14px;align-items:center}
.day>header span{font-size:14px;line-height:20px;color:var(--muted)}
.date{flex:none;text-align:center;padding-right:14px;border-right:3px solid var(--c)}
.date b{display:block;font-size:50px;line-height:48px}
h2{font-size:28px;line-height:32px}
.empty,.count{color:var(--muted);font-size:14px}
.day>.photos{margin-inline:0}
.photos{display:flex;gap:10px;overflow-x:auto;scrollbar-width:none;scroll-snap-type:x proximity;padding:0 20px;scroll-padding:0 20px}
figure{flex:none;max-width:84%;scroll-snap-align:start;width:min-content}
.open{display:block;cursor:zoom-in;scroll-margin-top:20vh}
.shut{display:none}
.photos img{display:block;height:280px;width:auto;min-width:120px;max-width:min(84vw,600px);object-fit:cover;border-radius:12px;background:var(--surface-3)}
figcaption{margin-top:6px;font-size:13px;line-height:18px;color:var(--muted)}
.photos:has(figure:target){position:fixed;inset:0;z-index:9;margin:0;padding:0;gap:0;background:#000;scroll-padding:0;scroll-snap-type:x mandatory;overscroll-behavior:contain;touch-action:pan-x pinch-zoom}
.photos:has(figure:target) figure{position:relative;width:100%;height:100%;max-width:none;scroll-snap-stop:always}
.photos:has(figure:target) .open{height:100%}
.photos:has(figure:target) img{width:100%;height:100%;max-width:none;border-radius:0;object-fit:contain;background:none}
.photos:has(figure:target) figcaption{position:absolute;inset:auto 0 0;margin:0;padding:40px 20px 24px;font-size:15px;line-height:22px;color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.75))}
.photos:has(figure:target) .shut{display:block;position:absolute;inset:0;cursor:zoom-out;color:#fff;text-decoration:none}
.shut i,.shut::after{position:absolute;top:14px;height:36px;line-height:36px;border-radius:18px;background:rgba(0,0,0,.55);font-style:normal}
.shut i{left:14px;padding:0 12px;font-size:14px;font-variant-numeric:tabular-nums}
.shut::after{content:'\\00d7';right:14px;width:36px;text-align:center;font-size:26px}
.count{margin-top:-8px}
.diary p{font-size:19px;line-height:28px}
.happened ul{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.happened li{font-size:14px;line-height:20px;padding:4px 11px;border-radius:14px}
.done{background:var(--ok-tint);color:var(--ok-ink)}.new{background:var(--night-tint);color:var(--night-ink)}li.gone{background:var(--surface-3);color:var(--ink-2)}.gone{text-decoration:line-through}
.stay{display:flex;gap:12px;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:14px 16px}
.stay>div,.plan li>div{flex:1}
.stay b,.plan b{display:block;font-weight:600;line-height:22px}
.stay span,.plan span{display:block;font-size:14px;line-height:20px;color:var(--muted)}
.plan{border-bottom:1px solid var(--line)}
.plan li{display:flex;gap:14px;padding:12px 0;border-top:1px solid var(--line)}
time{flex:0 0 44px;font-size:14px;line-height:22px;color:var(--muted);font-variant-numeric:tabular-nums}
.pin{flex:none;width:44px;height:44px;margin:-6px -8px 0 0;display:flex;align-items:center;justify-content:center}
.pin svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8}
summary{min-height:44px;line-height:44px;font-size:15px;color:var(--accent);cursor:pointer}
.extra{padding:40px 20px 8px}
.extra>p{margin-top:4px}
h3{font-size:20px;line-height:26px;margin:22px 0 10px}
article{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:16px;margin-top:10px}
article img{display:block;width:100%;border-radius:10px;background:#fff;margin-bottom:12px}
article p{font-size:19px;line-height:27px}
article span{display:block;margin-top:8px;font-size:14px;line-height:20px;color:var(--muted)}
.cat{padding:14px 0;border-top:1px solid var(--line)}
.cat:first-of-type{margin-top:16px}
.cat>div:first-child{display:flex;justify-content:space-between;gap:12px}
.cat b{font-weight:600}.cat i{font-style:normal;color:var(--muted)}
.bar{height:8px;border-radius:4px;background:var(--surface-3);margin:8px 0 6px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--ok)}.bar .over{background:var(--warn)}
.list{padding:28px 20px 8px}
.list header{display:flex;align-items:flex-start;justify-content:space-between}
.list header p{color:var(--muted)}.list .theme{margin:-4px -14px 0 0}
.list h2{font-size:24px;margin:28px 0 4px}
.card{display:flex;gap:14px;align-items:center;padding:12px 0;border-bottom:1px solid var(--line);color:var(--ink);text-decoration:none;scroll-margin-top:30vh}
.card .cover{flex:none;width:112px;height:84px;border-radius:12px}
.card b,.card span span{display:block}
.card b{font:500 21px/25px Newsreader,Georgia,serif;letter-spacing:-.01em}
.card span span{font-size:14px;line-height:20px;color:var(--muted)}
@supports selector(:has(*)){.all .trip:not(:target,:has(:target)),.all:has(.trip:target,.trip :target) .list{display:none}}
footer{border-top:1px solid var(--line);margin-top:28px;padding:20px 20px 36px;font-size:14px;line-height:20px;color:var(--muted)}
@media print{.bar-top{display:none}.photos{flex-wrap:wrap}}`

// Marks today in the row of days, keeps the light/dark choice where the phone
// allows it, and around the full-screen photos puts you back where you were,
// with the row at the photo you got to. Holds nothing from the trip.
export const PAGE_SCRIPT = `(function(){var d=new Date(),t=d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2);function today(){document.querySelectorAll('nav a[data-date="'+t+'"]').forEach(function(a){var n=a.parentNode;if(a.className||!n.offsetWidth)return;a.className='today';a.setAttribute('aria-current','date');if(a.getBoundingClientRect().right>n.getBoundingClientRect().right)n.scrollLeft=a.offsetLeft-n.offsetWidth/2})}today();addEventListener('hashchange',today);var f=document.getElementById('flip'),m=matchMedia('(prefers-color-scheme: dark)'),k='khiimori-page-theme';try{var s=localStorage.getItem(k);if(s)f.checked=(s==='dark')!==m.matches}catch(e){}f.addEventListener('change',function(){try{localStorage.setItem(k,f.checked!==m.matches?'dark':'light')}catch(e){}});var g=null,at=0,y=null,mine=false;function shot(){var h=location.hash;return/^#(t\\d+-)?p\\d+-\\d+$/.test(h)?document.getElementById(h.slice(1)):null}function moved(){var s=shot();if(s){g=s.parentNode;at=[].indexOf.call(g.children,s)}else if(g){var r=g,c=r.children[at];g=null;mine=false;if(c)r.scrollLeft+=c.getBoundingClientRect().left-r.getBoundingClientRect().left-20;if(y!==null)scrollTo(0,y);y=null}}function shut(){if(mine){mine=false;history.back()}else if(g)location.replace(g.children[at].querySelector('.shut').hash)}addEventListener('hashchange',moved);moved();document.addEventListener('scroll',function(e){if(g&&e.target===g&&getComputedStyle(g).position==='fixed')at=Math.round(g.scrollLeft/g.clientWidth)},true);document.addEventListener('click',function(e){var o=e.target.closest('.open,.shut');if(!o)return;if(o.className==='open'){y=scrollY;mine=true}else{e.preventDefault();shut()}});document.addEventListener('keydown',function(e){if(!g)return;if(e.key==='Escape')shut();var d=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0;if(d){e.preventDefault();g.scrollBy({left:d*g.clientWidth,behavior:'smooth'})}})})()`
