/* ==========================================================================
   THE PANEL HEADER — one copy, used by every stand-alone admin page (Leads, Click-outs, Trending ads,
   Strategy) so they all wear exactly the header of the main panel (/admin): FERUM AI wordmark, the grey
   segmented menu with the current page as a black pill, the Insights / Manage / Old store tools menus,
   the green Live stamp and Sign out.

   Menu items that live inside the main panel link to /admin#tab=<name>; the panel opens that section.
   Everything is scoped under header.fxh, so a page's own CSS can't bend it, and the script is
   self-contained. Pages put  <!--FERUM_HEADER-->  where the header goes; withHeader() fills it in.
   ========================================================================== */

const CHEV = '<svg class="fxchev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const TOP = [
  ["home", "/admin", "Home"],
  ["leads", "/admin/leads", "Leads"],
  ["clicks", "/admin/clicks", "Click-outs"],
  ["trends", "/admin/trends", "Trending ads"],
  ["meta", "/admin/meta", "Meta Ads"],
  ["whatsapp", "/admin/whatsapp", "WhatsApp"],
  ["strategy", "/admin/strategy", "Strategy"],
];
const MENUS = [
  ["Insights", [["analytics", "Analytics"], ["adalerts", "Ad alerts"]]],
  ["Manage", [["team", "Team"], ["pages", "Landing pages"], ["sites", "Connected sites"], ["settings", "Settings"], ["/admin/meta/offer-terms", "Offer terms"]]],
  ["Old store tools", [
    ["#Orders"], ["orders", "Orders"], ["cpr", "CPR"], ["dakiya", "Dakiya"], ["delivery", "Delivery / NDR"], ["tgaddr", "Address lookup"],
    ["#Messaging"], ["wa", "WhatsApp Messages"], ["dkc", "Dakiya campaigns"], ["bolna", "Nutri Voice AI"],
    ["#WABA Flow"], ["wabahome", "Dashboard"], ["wabainbox", "Inbox"], ["wabaalerts", "Notifications"], ["wabaflows", "Flows"], ["wabacopy", "Message copy"],
    ["#Calls"], ["calls", "All call leads"],
    ["#Reports"], ["complaints", "Complaints"], ["pnl", "P&amp;L"], ["forecast", "Forecast"], ["adsim", "Said yes · map"],
  ], true],
];

export const HEADER_CSS = `
header.fxh{position:sticky;top:0;z-index:80;display:flex;align-items:center;justify-content:space-between;gap:16px;height:74px;margin:0;
  padding:0 max(24px,calc((100vw - 1480px) / 2 + 24px));background:rgba(255,255,255,.88);-webkit-backdrop-filter:saturate(180%) blur(10px);backdrop-filter:saturate(180%) blur(10px);
  border:0;border-bottom:1px solid #ebebee;box-shadow:0 1px 0 rgba(16,24,40,.02);color:#0c0c0d;flex-wrap:nowrap;
  font:14px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
header.fxh *{box-sizing:border-box;text-transform:none;letter-spacing:normal;font-family:inherit;min-height:0;min-width:0;width:auto;height:auto;float:none}
header.fxh .fxbrand{margin:0;font-size:.86rem;font-weight:800;letter-spacing:.2em;text-transform:none;white-space:nowrap;color:#0c0c0d;text-decoration:none}
header.fxh .fxtabs{display:flex;flex-wrap:nowrap;align-items:center;gap:4px;background:#f1f1f3;border:1px solid #ebebee;border-radius:13px;padding:5px;margin:0}
header.fxh .fxtabs>a,header.fxh .fxtop{display:inline-flex;align-items:center;gap:6px;padding:8px 16px;margin:0;border:0;border-radius:9px;background:transparent;
  font-family:inherit;font-weight:600;font-size:.83rem;line-height:1.5;color:#52525b;text-decoration:none;white-space:nowrap;cursor:pointer;box-shadow:none}
header.fxh .fxtabs>a:hover,header.fxh .fxtop:hover,header.fxh .fxgroup.open>.fxtop{background:#fff;color:#0c0c0d;box-shadow:0 1px 2px rgba(16,24,40,.08)}
header.fxh .fxtabs>a.on{background:#0c0c0d;color:#fff;box-shadow:0 2px 6px rgba(12,12,13,.2)}
header.fxh a:focus,header.fxh button:focus{outline:none}
header.fxh a:focus-visible,header.fxh button:focus-visible{outline:2px solid #0c0c0d;outline-offset:2px}
header.fxh .fxtabs>*,header.fxh .fxtop,header.fxh .fxbrand,header.fxh .fxmeta,header.fxh .fxout{flex:none}
header.fxh .fxchev{width:12px;height:12px;opacity:.6;flex:none;transition:transform .12s ease}
header.fxh .fxgroup{position:relative} header.fxh .fxgroup.open .fxchev{transform:rotate(180deg)}
header.fxh .fxold>.fxtop{color:#8a8a93}
header.fxh .fxmenu{display:none;position:absolute;top:calc(100% + 9px);left:0;z-index:90;background:#fff;border:1px solid #ebebee;border-radius:14px;
  box-shadow:0 6px 18px rgba(16,24,40,.09),0 2px 4px rgba(16,24,40,.05);padding:8px;min-width:230px;max-width:min(92vw,360px);max-height:70vh;overflow:auto}
header.fxh .fxgroup.open .fxmenu{display:grid;gap:2px}
header.fxh .fxmenu a{display:block;padding:9px 14px;border-radius:8px;color:#0c0c0d;font-weight:600;font-size:.83rem;text-decoration:none;white-space:nowrap;margin:0}
header.fxh .fxmenu a:hover{background:#f1f1f3}
header.fxh .fxsub{padding:10px 14px 4px;font-size:.66rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#767680}
header.fxh .fxmeta{display:flex;align-items:center;gap:16px;font-size:.74rem;color:#767680;white-space:nowrap;margin:0}
header.fxh .fxlive{display:inline-flex;align-items:center;gap:6px}
header.fxh .fxlive i{width:7px;height:7px;border-radius:50%;background:#1d7a44;box-shadow:0 0 0 3px rgba(29,122,68,.14)}
header.fxh .fxout{display:inline-flex;align-items:center;padding:6px 12px;margin:0;border:1px solid #dfdfe4;border-radius:9px;background:#fff;color:#0c0c0d;font-weight:600;font-size:.83rem;text-decoration:none;box-shadow:0 1px 2px rgba(16,24,40,.05)}
header.fxh .fxout:hover{border-color:#0c0c0d}
@media (min-width:761px) and (max-width:1180px){
  header.fxh{gap:10px} header.fxh .fxbrand{font-size:.74rem;letter-spacing:.14em} header.fxh .fxtabs{gap:1px;padding:4px}
  header.fxh .fxtabs>a,header.fxh .fxtop{padding:7px 9px;font-size:.76rem;gap:3px} header.fxh .fxlive .fxt{display:none} header.fxh .fxmeta{gap:8px}}
@media (max-width:760px){
  header.fxh{height:auto;flex-wrap:wrap;padding:10px 12px;gap:8px}
  header.fxh .fxtabs{order:3;width:100%;overflow-x:auto;scrollbar-width:none} header.fxh .fxtabs::-webkit-scrollbar{display:none}
  header.fxh .fxtabs>a,header.fxh .fxtop{padding:7px 10px;font-size:.78rem}
  header.fxh .fxlive{display:none} header.fxh .fxgroup{position:static} header.fxh .fxmenu{position:fixed;left:12px;right:12px;top:auto;min-width:0;max-width:none}}
`;

const HEADER_JS = `(function(){
  var h=document.querySelector("header.fxh"); if(!h) return;
  var groups=h.querySelectorAll(".fxgroup");
  function closeAll(){ for(var i=0;i<groups.length;i++) groups[i].classList.remove("open"); }
  for(var i=0;i<groups.length;i++)(function(g){ g.querySelector(".fxtop").addEventListener("click",function(e){ e.stopPropagation(); var o=g.classList.contains("open"); closeAll(); if(!o) g.classList.add("open"); }); })(groups[i]);
  document.addEventListener("click",function(e){ if(!e.target.closest||!e.target.closest(".fxmenu")) closeAll(); });
  document.addEventListener("keydown",function(e){ if(e.key==="Escape") closeAll(); });
  window.ferumStamp=function(){ var t=h.querySelector(".fxt"); if(!t) return; try{ t.textContent="Live · "+new Date().toLocaleTimeString("en-IN",{timeZone:"Asia/Kolkata",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:true})+" IST"; }catch(e){} };
  window.ferumStamp();
  var tabs=h.querySelector(".fxtabs"), on=tabs&&tabs.querySelector("a.on"); if(tabs&&on&&tabs.scrollWidth>tabs.clientWidth) tabs.scrollLeft=on.offsetLeft-60;
})();`;

export function headerHtml(active) {
  const top = TOP.map(([k, href, label]) => '<a href="' + href + '"' + (k === active ? ' class="on" aria-current="page"' : "") + ">" + label + "</a>").join("");
  const menus = MENUS.map(([label, items, old]) => '<div class="fxgroup' + (old ? " fxold" : "") + '"><button class="fxtop" type="button" aria-haspopup="true">' + label + CHEV + '</button><div class="fxmenu">' +
    items.map((it) => (it[0][0] === "#" ? '<div class="fxsub">' + it[0].slice(1) + "</div>" : '<a href="' + (it[0][0] === "/" ? it[0] : "/admin#tab=" + it[0]) + '">' + it[1] + "</a>")).join("") + "</div></div>").join("");
  return '<style>' + HEADER_CSS + '</style><header class="fxh"><a class="fxbrand" href="/admin">FERUM AI</a><nav class="fxtabs" aria-label="Panel">' + top + menus +
    '</nav><span class="fxmeta"><span class="fxlive" title="Time this page was loaded"><i></i><span class="fxt"></span></span><a class="fxout" href="/admin/logout">Sign out</a></span></header>' +
    "<script>" + HEADER_JS + "</script>";
}

/* Fill the <!--FERUM_HEADER--> placeholder of a page. Throws at startup if a page lost its placeholder, so a
   page can never silently ship without the header. */
export function withHeader(html, active) {
  if (!html.includes("<!--FERUM_HEADER-->")) throw new Error("page for '" + active + "' has no <!--FERUM_HEADER--> placeholder");
  return html.replace("<!--FERUM_HEADER-->", headerHtml(active));
}
