/* ==========================================================================
   OFFER TERMS — the public page the exclusive offer links to (/offer-terms), and its editor in the admin
   (Manage › Offer terms, /admin/meta/offer-terms).

   Owner, 2026-12-03: "create a small offer terms page in the settings where I manually will put the offer; it should
   be a hyperlink, with contact and all; for now the terms I told you; also mention the discount depends on the answers
   and the discount is given by Compare.com". Stored in the setting offer_terms ({title, body, phone, address, email,
   updatedAt}). The body is plain text: a blank line starts a new paragraph, "## " starts a heading, "- " a bullet.
   Everything is escaped on the way out, so nothing typed in the editor can run on the public page.
   ========================================================================== */

const clip = (v, n) => String(v == null ? "" : v).replace(/\r/g, "").slice(0, n);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const DEFAULT_TERMS = {
  title: "Exclusive offer terms",
  phone: "+1 (774) 278-6408",
  address: "SmartRateFind, 1445 Woodmont Ln NW #3578, Atlanta, GA 30318",
  email: "",
  body: `## Who the offer is for
This offer is for drivers in the United States who come to SmartRateFind by tapping one of our ads on Meta (Facebook or Instagram). It is not available if you go to our partner's website directly.

## What you get
Extra savings of 30–40% on your car insurance rate.

## The discount is given by Compare.com
The discount is given by our comparison partner, Compare.com, not by SmartRateFind. SmartRateFind is a comparison service and does not sell insurance. Final prices, eligibility and coverage are decided by Compare.com and the insurance companies it works with.

## Your discount depends on your answers
- Your savings are worked out from the answers you give on Compare.com's form.
- The extra 30–40% is only given when you fill in the whole form and answer every question.
- The prices shown on our page ($189/mo down to $59/mo) are an example only: the regular savings from comparing, plus the extra 30–40%. Your price depends on your answers.

## No obligation
Seeing your offer is free. Even with the discount, if you don't like the offer, you don't have to take it.

## Your offer number
The offer number on our page is a reference for your visit. It is passed to our partner automatically when you tap your age; you don't need to write it down.

## Questions
Contact us using the details below. You can also read our Terms of Use and Privacy Policy.`,
};

export function createOfferTerms({ getSetting, setSetting, isAuthed, send, withHeader, readJson, log }) {
  function terms() {
    let saved = {};
    try { saved = JSON.parse(getSetting("offer_terms") || "{}") || {}; } catch {}
    return { ...DEFAULT_TERMS, ...Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== undefined && v !== null)) };
  }
  function save(b) {
    const t = { title: clip(b.title, 120).trim() || DEFAULT_TERMS.title, body: clip(b.body, 20000).trim() || DEFAULT_TERMS.body,
      phone: clip(b.phone, 40).trim(), address: clip(b.address, 200).trim(), email: clip(b.email, 120).trim(), updatedAt: new Date().toISOString() };
    if (t.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t.email)) throw new Error("That email address doesn't look right.");
    setSetting("offer_terms", JSON.stringify(t));
    try { log && log({ action: "offer_terms", level: "account", name: "offer terms", after: { title: t.title, chars: t.body.length }, ok: true, ip: "owner" }); } catch {}
    return t;
  }

  // plain text -> safe HTML: "## " headings, "- " bullets, blank lines between paragraphs
  function bodyHtml(text) {
    const out = [];
    for (const block of String(text).split(/\n\s*\n/)) {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      let list = [];
      const flush = () => { if (list.length) { out.push("<ul>" + list.map((l) => "<li>" + esc(l) + "</li>").join("") + "</ul>"); list = []; } };
      let para = [];
      const flushP = () => { if (para.length) { out.push("<p>" + para.map(esc).join("<br>") + "</p>"); para = []; } };
      for (const l of lines) {
        if (l.startsWith("## ")) { flush(); flushP(); out.push("<h2>" + esc(l.slice(3)) + "</h2>"); }
        else if (/^[-•]\s+/.test(l)) { flushP(); list.push(l.replace(/^[-•]\s+/, "")); }
        else { flush(); para.push(l); }
      }
      flush(); flushP();
    }
    return out.join("\n");
  }

  function publicPage() {
    const t = terms();
    const tel = t.phone.replace(/[^\d+]/g, "");
    const updated = t.updatedAt ? new Date(t.updatedAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }) : "";
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.title)} · SmartRateFind</title>
<link rel="icon" href="/assets/brand/favicon.ico?v=5" sizes="any">
<link rel="icon" type="image/svg+xml" href="/assets/brand/favicon.svg?v=5">
<link rel="preload" href="/assets/fonts/plus-jakarta-sans-latin.woff2?v=1" as="font" type="font/woff2" crossorigin>
<style>@font-face{font-family:"Plus Jakarta Sans";font-style:normal;font-weight:200 800;font-display:swap;src:url(/assets/fonts/plus-jakarta-sans-latin.woff2?v=1) format("woff2")}</style>
<style>
  :root{--navy:#0D1E41;--go:#20AB56;--go-d:#178A44;--ink:#0E2041;--muted:#5A6785;--line:#E3E8F2;--ghost:#F6F8FC}
  *{box-sizing:border-box}
  body{margin:0;background:var(--ghost);color:var(--ink);font:17px/1.65 "Plus Jakarta Sans",system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  a{color:var(--go-d)}
  .bar{background:var(--navy)}
  .bar .in{max-width:760px;margin:0 auto;padding:0 20px;height:62px;display:flex;align-items:center}
  .bar img{height:24px;width:auto;display:block}
  main{max-width:760px;margin:0 auto;padding:28px 20px 56px}
  .doc{background:#fff;border:1px solid var(--line);border-radius:20px;padding:28px 26px}
  h1{margin:0 0 4px;font-size:clamp(26px,5vw,34px);line-height:1.15;letter-spacing:-.02em;font-weight:800}
  .upd{margin:0 0 6px;color:var(--muted);font-size:14px}
  h2{margin:26px 0 6px;font-size:19px;font-weight:800;letter-spacing:-.01em}
  p,li{color:#2C3B5C} ul{padding-left:22px;margin:6px 0} li{margin:4px 0}
  .contact{margin-top:26px;padding:16px 18px;border-radius:14px;background:#E5F6EC;border:1px solid #CBEBD7}
  .contact h2{margin-top:0}
  .contact p{margin:4px 0}
  .links{margin-top:18px;font-size:15px;color:var(--muted)}
  .back{display:inline-flex;align-items:center;gap:6px;margin-top:22px;padding:12px 22px;border-radius:99px;background:var(--go);color:#fff;font-weight:800;text-decoration:none}
  @media (max-width:560px){.doc{padding:22px 18px}}
</style>
</head>
<body>
<div class="bar"><div class="in"><a href="/"><img src="/assets/brand/logo-reverse-green.svg?v=1" alt="SmartRateFind" width="218" height="24"></a></div></div>
<main><div class="doc">
<h1>${esc(t.title)}</h1>
${updated ? `<p class="upd">Last updated ${esc(updated)}</p>` : ""}
${bodyHtml(t.body)}
<div class="contact"><h2>Contact us</h2>
${t.phone ? `<p>Phone: <a href="tel:${esc(tel)}">${esc(t.phone)}</a></p>` : ""}
${t.email ? `<p>Email: <a href="mailto:${esc(t.email)}">${esc(t.email)}</a></p>` : ""}
${t.address ? `<p>Mail: ${esc(t.address)}</p>` : ""}
<p><a href="/contact">Contact page</a></p></div>
<p class="links"><a href="/terms">Terms of Use</a> · <a href="/privacy">Privacy Policy</a> · <a href="/do-not-sell">Do Not Sell or Share My Personal Information</a></p>
<a class="back" href="/compare-auto-insurance" onclick="if(history.length>1){history.back();return false;}">&larr; Back to my offer</a>
</div></main>
</body>
</html>`;
  }

  const EDITOR = withHeader(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Offer terms — Ferum AI</title>
<style>
  :root{--ink:#0c0c0d;--muted:#6b6b75;--line:#ebebee;--bg:#f7f7f8;--go:#1d7a44;--go-bg:#e8f5ee;--bad:#b42318;--bad-bg:#fdecea;--blue:#1f5eff}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
  main{max-width:900px;margin:0 auto;padding:24px}
  .card{background:#fff;border:1px solid var(--line);border-radius:16px;padding:20px 22px;margin-bottom:16px}
  h1{font-size:1.35rem;margin:2px 0} .muted{color:var(--muted)} .small{font-size:.8rem}
  .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap} .sp{flex:1}
  label{display:flex;flex-direction:column;gap:4px;font-size:.75rem;font-weight:600;color:var(--muted);margin-bottom:12px}
  input,textarea{font:inherit;font-size:14px;border:1px solid #dfdfe4;border-radius:10px;padding:9px 11px;background:#fff;color:var(--ink)}
  textarea{min-height:420px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.55}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px} @media (max-width:700px){.grid{grid-template-columns:1fr}}
  button,.btn{font:inherit;font-weight:600;font-size:.85rem;border:1px solid #dfdfe4;background:#fff;color:var(--ink);border-radius:10px;padding:8px 14px;cursor:pointer;text-decoration:none}
  button.primary{background:var(--ink);color:#fff;border-color:var(--ink)}
  .banner{padding:10px 14px;border-radius:12px;margin:10px 0;font-size:.88rem} .banner.ok{background:var(--go-bg);color:var(--go)} .banner.bad{background:var(--bad-bg);color:var(--bad)}
  code{background:#f1f1f3;border-radius:5px;padding:1px 5px}
</style></head><body>
<!--FERUM_HEADER-->
<main>
  <div class="card">
    <div class="row"><div><h1>Offer terms</h1>
      <div class="muted small">The public page the exclusive offer links to: <a href="/offer-terms" target="_blank" rel="noopener">smartratefind.com/offer-terms</a>. Change the wording here and press Save; the page updates at once.</div></div>
      <div class="sp"></div><a class="btn" href="/offer-terms" target="_blank" rel="noopener">Open the page</a></div>
    <div id="msg"></div>
  </div>
  <div class="card">
    <label>Title<input id="title"></label>
    <label>Terms text <span class="small">A blank line starts a new paragraph · <code>## </code> at the start of a line makes a heading · <code>- </code> makes a bullet</span><textarea id="body"></textarea></label>
    <div class="grid">
      <label>Phone<input id="phone"></label>
      <label>Email (optional)<input id="email" type="email"></label>
    </div>
    <label>Mailing address<input id="address"></label>
    <div class="row"><button class="primary" id="save">Save</button><button id="reset" title="Put back the wording the offer started with">Restore the original wording</button><span class="small muted" id="upd"></span></div>
  </div>
</main>
<script>
var $=function(id){return document.getElementById(id);},D=null;
function say(t,c){ $("msg").innerHTML=t?'<div class="banner '+(c||"ok")+'">'+t+'</div>':""; }
function fill(t){ ["title","body","phone","email","address"].forEach(function(k){ $(k).value=t[k]||""; });
  $("upd").textContent=t.updatedAt?"Last saved "+new Date(t.updatedAt).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"Not saved yet: the page shows the original wording"; }
fetch("/api/admin/meta/offer-terms").then(function(r){return r.json();}).then(function(j){ if(!j.ok) throw new Error(j.error); D=j; fill(j.terms); }).catch(function(e){ say(e.message,"bad"); });
$("save").onclick=function(){ var b={}; ["title","body","phone","email","address"].forEach(function(k){ b[k]=$(k).value; });
  fetch("/api/admin/meta/offer-terms",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(function(r){return r.json();})
    .then(function(j){ if(!j.ok) throw new Error(j.error); fill(j.terms); say('Saved. <a href="/offer-terms" target="_blank" rel="noopener">See the page</a>'); }).catch(function(e){ say(e.message,"bad"); }); };
$("reset").onclick=function(){ if(!D||!confirm("Put back the original wording? Press Save afterwards to publish it.")) return; fill(Object.assign({},D.defaults,{updatedAt:""})); say("Original wording put back in the boxes. Press Save to publish it."); };
</script>
</body></html>`, "meta");

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (method === "GET" && (path === "/offer-terms" || path === "/offer-terms/")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" });
      res.end(publicPage()); return true;
    }
    if (path === "/admin/meta/offer-terms" || path === "/admin/meta/offer-terms/") {
      if (method !== "GET") return false;
      if (!isAuthed(req)) { res.writeHead(302, { Location: "/admin/login" }); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(EDITOR); return true;
    }
    if (path === "/api/admin/meta/offer-terms") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      try {
        if (method === "GET") { send(res, 200, { ok: true, terms: terms(), defaults: DEFAULT_TERMS }, { "Cache-Control": "no-store" }); return true; }
        if (method === "POST") { const t = save(await readJson(req)); send(res, 200, { ok: true, terms: t }, { "Cache-Control": "no-store" }); return true; }
      } catch (e) { send(res, 200, { ok: false, error: e.message }, { "Cache-Control": "no-store" }); return true; }
    }
    return false;
  }
  return { handle, terms, bodyHtml };
}
