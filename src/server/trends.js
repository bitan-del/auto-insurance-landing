/* ==========================================================================
   TRENDING ADS — what is winning on Meta in our own categories (Ferum → Trending ads, /admin/trends).

   The scanner container (../../scanner/scan.mjs) reads the public Meta Ad Library once a day per category
   (US, active, exact phrase, Meta's "total impressions" order) and posts the ads here. Each scan is kept,
   so the rankings come from our own daily history, the same four readings deepsolv.ai publishes:

     Best performing   default; 50% placement + 25% momentum + 25% staying power
     Top impressions   placement in Meta's impressions order as a percentile of the scan (so rank 10 of 200
                       and rank 5 of 100 score the same)
     Rising momentum   percentile gained since the scan ~7 days earlier, counted only for ads now in the
                       top 40% (a new entrant counts as rising from zero)
     Sustained         share of the last 30 days' scans in which the ad sat in the top 40%; "held every
                       scan" needs at least 7 days of history before it is claimed

   Tags: Scaled (3+ copies of the same creative, or several versions), Long-running (live 30+ days),
   Rising (gained 15+ percentile points).

   Routes: POST /api/internal/trends/ingest, GET /api/internal/trends/categories (scanner, X-Scanner-Key);
   /admin/trends, GET /api/admin/trends?cat=&sort=&media=, POST /api/admin/trends/scan, GET /api/admin/trends/status.
   ========================================================================== */
import crypto from "node:crypto";

export const CATEGORIES = [
  { key: "auto-insurance", label: "Auto insurance", query: "auto insurance" },
  { key: "credit-cards", label: "Credit cards", query: "credit card" },
  { key: "debt-relief", label: "Debt relief", query: "debt relief" },
  { key: "auto-warranty", label: "Auto warranty", query: "car warranty" },
  { key: "home-improvement", label: "Home improvement", query: "roof replacement" },
];
const TOP = 0.4;          // "top 40%"
const DAY = 86400000;

const STOP = new Set("a an and are as at be by can for from get has have how i if in is it its just more my no not now of on or our out see so than that the their them this to up us was we what when who why will with you your yours".split(" "));

export function createTrends({ db, isAuthed, send, readBody, getSetting, setSetting }) {
  db.exec(`CREATE TABLE IF NOT EXISTS trend_scans (id INTEGER PRIMARY KEY AUTOINCREMENT, cat TEXT, query TEXT, at TEXT, n INTEGER, total INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS trend_ads (scan_id INTEGER, rank INTEGER, ad_id TEXT, advertiser TEXT, start TEXT, dup INTEGER,
    multi INTEGER, media TEXT, cta TEXT, copy TEXT, host TEXT, img TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_ads_scan ON trend_ads(scan_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_ads_ad ON trend_ads(ad_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_scans_cat ON trend_scans(cat, at)");

  const scannerKey = () => {
    let k = process.env.SCANNER_KEY || getSetting("trends_scanner_key");
    if (!k) { k = crypto.randomBytes(24).toString("hex"); setSetting("trends_scanner_key", k); }
    return k;
  };
  const scannerUrl = () => process.env.SCANNER_URL || "http://scanner:9090";
  const categories = () => {
    let over = {}; try { over = JSON.parse(getSetting("trends_queries") || "{}") || {}; } catch {}
    return CATEGORIES.map((c) => ({ ...c, query: over[c.key] || c.query }));
  };

  function ingest(b) {
    const cat = categories().find((c) => c.key === b.key);
    if (!cat || !Array.isArray(b.ads)) return { ok: false, error: "bad payload" };
    const ads = b.ads.slice(0, 500);
    const at = /^\d{4}-\d\d-\d\dT/.test(b.at || "") ? b.at : new Date().toISOString();
    db.exec("BEGIN");
    try {
      const sid = db.prepare("INSERT INTO trend_scans (cat, query, at, n, total) VALUES (?, ?, ?, ?, ?)")
        .run(cat.key, String(b.query || cat.query).slice(0, 80), at, ads.length, Number(b.total) || null).lastInsertRowid;
      const ins = db.prepare("INSERT INTO trend_ads (scan_id, rank, ad_id, advertiser, start, dup, multi, media, cta, copy, host, img) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      ads.forEach((a, i) => ins.run(sid, Number(a.rank) || i + 1, String(a.id || "").slice(0, 40), String(a.advertiser || "").slice(0, 120),
        String(a.start || "").slice(0, 20), Math.max(1, Number(a.dup) || 1), a.multi ? 1 : 0, ["video", "carousel", "image"].includes(a.media) ? a.media : "image",
        String(a.cta || "").slice(0, 40), JSON.stringify((Array.isArray(a.copy) ? a.copy : []).slice(0, 6).map((x) => String(x).slice(0, 400))),
        String(a.host || "").slice(0, 100), /^https:\/\//.test(a.img || "") ? String(a.img).slice(0, 900) : ""));
      db.exec("COMMIT");
      return { ok: true, scan: Number(sid), n: ads.length };
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  /* One scan per calendar day per category counts (the latest that day). */
  function dailyScans(cat, sinceMs) {
    const rows = db.prepare("SELECT id, at, n FROM trend_scans WHERE cat = ? AND at >= ? ORDER BY at").all(cat, new Date(sinceMs).toISOString());
    const byDay = new Map();
    for (const r of rows) byDay.set(r.at.slice(0, 10), r);
    return [...byDay.values()];
  }

  function ranked(catKey) {
    const latest = db.prepare("SELECT * FROM trend_scans WHERE cat = ? ORDER BY at DESC LIMIT 1").get(catKey);
    if (!latest) return { latest: null, ads: [], history: { days: 0 } };
    const now = Date.parse(latest.at);
    const days = dailyScans(catKey, now - 30 * DAY);
    const pctOf = (rank, n) => (n > 1 ? 1 - (rank - 1) / (n - 1) : 1);
    // rank of every ad in every daily scan of the window
    const seen = new Map();   // ad_id -> [{day, pct, top}]
    const q = db.prepare("SELECT ad_id, rank FROM trend_ads WHERE scan_id = ?");
    for (const s of days) for (const r of q.all(s.id)) {
      if (!seen.has(r.ad_id)) seen.set(r.ad_id, []);
      seen.get(r.ad_id).push({ day: s.at.slice(0, 10), pct: pctOf(r.rank, s.n), top: r.rank <= Math.ceil(s.n * TOP) });
    }
    // the comparison scan for momentum: the newest one at least 6 days older than the latest, else the oldest
    const older = days.filter((s) => now - Date.parse(s.at) >= 6 * DAY).pop() || (days.length > 1 ? days[0] : null);
    const thenRank = new Map();
    if (older && older.id !== latest.id) for (const r of q.all(older.id)) thenRank.set(r.ad_id, pctOf(r.rank, older.n));
    const rows = db.prepare("SELECT * FROM trend_ads WHERE scan_id = ? ORDER BY rank").all(latest.id);
    const ads = rows.map((a) => {
      const pct = pctOf(a.rank, latest.n);
      const top = a.rank <= Math.ceil(latest.n * TOP);
      const hist = seen.get(a.ad_id) || [];
      const rise = older && older.id !== latest.id && top ? pct - (thenRank.get(a.ad_id) ?? 0) : 0;
      const held = days.length ? hist.filter((h) => h.top).length / days.length : 0;
      const startMs = Date.parse(a.start);
      const liveDays = Number.isFinite(startMs) ? Math.max(0, Math.round((now - startMs) / DAY)) : null;
      const sustained = days.length >= 7 && held === 1;
      const tags = [];
      if (a.dup >= 3 || a.multi) tags.push("Scaled");
      if (liveDays != null && liveDays >= 30) tags.push("Long-running");
      if (rise >= 0.15) tags.push("Rising");
      if (sustained) tags.push("Sustained");
      return {
        id: a.ad_id, rank: a.rank, advertiser: a.advertiser, start: a.start, liveDays, dup: a.dup, multi: !!a.multi, media: a.media, cta: a.cta,
        copy: JSON.parse(a.copy || "[]"), host: a.host, img: a.img, tags,
        scores: { impressions: round(pct), rising: round(Math.max(0, rise)), sustained: round(held), best: round(0.5 * pct + 0.25 * Math.min(1, Math.max(0, rise) * 2) + 0.25 * held) },
        link: "https://www.facebook.com/ads/library/?id=" + encodeURIComponent(a.ad_id),
      };
    });
    return { latest: { at: latest.at, n: latest.n, total: latest.total, query: latest.query },
      history: { days: days.length, comparedWith: older && older.id !== latest.id ? older.at : null }, ads };
  }
  const round = (x) => Math.round(x * 1000) / 1000;

  /* What the leaders have in common — the "strategy" read for a category (top 50 by best performing). */
  function strategy(ads) {
    const top = ads.slice().sort((a, b) => b.scores.best - a.scores.best).slice(0, 50);
    if (!top.length) return null;
    const share = (f) => Math.round((top.filter(f).length / top.length) * 100);
    const count = (arr) => { const m = new Map(); arr.forEach((x) => x && m.set(x, (m.get(x) || 0) + 1)); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
    const primary = (a) => (a.copy[0] || "");
    const phrases = new Map();
    for (const a of top) {
      const words = a.copy.join(" ").toLowerCase().replace(/[^a-z0-9$% ]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w));
      const seenHere = new Set();
      for (let i = 0; i < words.length - 1; i++) { const p = words[i] + " " + words[i + 1]; if (!seenHere.has(p)) { seenHere.add(p); phrases.set(p, (phrases.get(p) || 0) + 1); } }
    }
    const lens = top.map((a) => primary(a).length).filter(Boolean).sort((a, b) => a - b);
    return {
      based_on: top.length,
      formats: { video: share((a) => a.media === "video"), image: share((a) => a.media === "image"), carousel: share((a) => a.media === "carousel") },
      medianPrimaryText: lens.length ? lens[Math.floor(lens.length / 2)] : null,
      withNumber: share((a) => /\$\s?\d|\d+%/.test(a.copy.join(" "))),
      questions: share((a) => /\?/.test(primary(a))),
      scaled: share((a) => a.tags.includes("Scaled")),
      longRunning: share((a) => a.tags.includes("Long-running")),
      ctas: count(top.map((a) => a.cta || "none")).slice(0, 5),
      advertisers: count(ads.slice(0, 100).map((a) => a.advertiser)).slice(0, 8),
      landingSites: count(ads.slice(0, 100).map((a) => a.host)).slice(0, 8),
      phrases: [...phrases.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 12),
    };
  }

  async function scanner(path, body) {
    const r = await fetch(scannerUrl() + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", "X-Scanner-Key": scannerKey() },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
    return r.json();
  }

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (path.startsWith("/api/internal/trends/")) {
      if (req.headers["x-scanner-key"] !== scannerKey()) { send(res, 401, { error: "unauthorized" }); return true; }
      if (method === "GET" && path === "/api/internal/trends/categories") { send(res, 200, { categories: categories() }); return true; }
      if (method === "POST" && path === "/api/internal/trends/ingest") {
        const b = await readBody(req, 8 * 1024 * 1024);
        try { send(res, 200, ingest(b)); } catch (e) { send(res, 500, { ok: false, error: e.message }); }
        return true;
      }
      send(res, 404, { error: "not found" }); return true;
    }
    if (!(path === "/admin/trends" || path.startsWith("/api/admin/trends"))) return false;
    if (!isAuthed(req)) {
      if (path === "/admin/trends") { res.writeHead(302, { Location: "/admin/login" }); res.end(); } else send(res, 401, { error: "unauthorized" });
      return true;
    }
    if (method === "GET" && path === "/admin/trends") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(PAGE);
      return true;
    }
    if (method === "GET" && path === "/api/admin/trends") {
      const p = new URL(url, "http://x").searchParams;
      const cat = categories().find((c) => c.key === p.get("cat")) || categories()[0];
      const r = ranked(cat.key);
      const sortKey = { best: "best", impressions: "impressions", rising: "rising", sustained: "sustained" }[p.get("sort")] || "best";
      const media = ["video", "image", "carousel"].includes(p.get("media")) ? p.get("media") : "";
      let list = r.ads.slice().sort((a, b) => b.scores[sortKey] - a.scores[sortKey] || a.rank - b.rank);
      if (sortKey === "rising") list = list.filter((a) => a.scores.rising > 0);
      if (sortKey === "sustained") list = list.filter((a) => a.scores.sustained > 0);
      if (media) list = list.filter((a) => a.media === media);
      send(res, 200, { ok: true, categories: categories(), cat, sort: sortKey, media, latest: r.latest, history: r.history,
        strategy: strategy(r.ads), ads: list.slice(0, 60), shown: Math.min(60, list.length), matching: list.length }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "POST" && path === "/api/admin/trends/scan") {
      const b = await readBody(req);
      const jobs = (b.all ? categories() : categories().filter((c) => c.key === b.cat)).map((c) => ({ key: c.key, query: c.query }));
      try { send(res, 200, { ok: true, ...(await scanner("/scan", { jobs })) }); }
      catch (e) { send(res, 200, { ok: false, error: "The scanner is not reachable (" + e.message + ")." }); }
      return true;
    }
    if (method === "GET" && path === "/api/admin/trends/status") {
      try { send(res, 200, { ok: true, ...(await scanner("/status")) }, { "Cache-Control": "no-store" }); }
      catch (e) { send(res, 200, { ok: false, error: "The scanner is not reachable (" + e.message + ")." }); }
      return true;
    }
    send(res, 404, { error: "not found" }); return true;
  }
  return { handle, ingest, ranked, strategy };
}

/* ---------------- admin page (vanilla; visitor-supplied text only ever goes in via textContent) ---------------- */
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trending ads — Ferum AI</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#f4f4f2;color:#111;font:14px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  header{display:flex;align-items:center;gap:16px;padding:14px 20px;background:#fff;border-bottom:1px solid #e3e3df;position:sticky;top:0;z-index:5}
  header h1{margin:0;font-size:14px;letter-spacing:.14em;text-transform:uppercase} header a{margin-left:auto;color:#111;font-size:13px}
  main{max-width:1280px;margin:0 auto;padding:18px 16px 60px}
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
  .tabs button{border:1px solid #ddd;background:#fff;border-radius:99px;padding:8px 14px;font:inherit;font-weight:600;cursor:pointer}
  .tabs button.on{background:#111;color:#fff;border-color:#111}
  .bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
  select,.btn{border:1px solid #ccc;background:#fff;border-radius:8px;padding:8px 10px;font:inherit}
  .btn{background:#111;color:#fff;border-color:#111;font-weight:600;cursor:pointer} .btn.ghost{background:#fff;color:#111}
  .muted{color:#777;font-size:12px} .err{color:#b4452b}
  .how{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin:0 0 14px}
  .how div{background:#fff;border:1px solid #e3e3df;border-radius:10px;padding:10px 12px;font-size:12px;color:#555}
  .how b{display:block;color:#111;font-size:13px;margin-bottom:2px}
  .strat{background:#fff;border:1px solid #e3e3df;border-radius:12px;padding:14px 16px;margin-bottom:16px}
  .strat h2{margin:0 0 10px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#555}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:10px}
  .kpis div{background:#f7f7f5;border-radius:8px;padding:8px 10px} .kpis b{display:block;font-size:20px}
  .lists{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;font-size:13px}
  .lists h3{margin:0 0 4px;font-size:12px;color:#555} .lists ol{margin:0;padding-left:18px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}
  .ad{background:#fff;border:1px solid #e3e3df;border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
  .ad .top{display:flex;align-items:center;gap:8px;padding:10px 12px 6px}
  .ad .rk{font-weight:800;color:#999;min-width:30px} .ad .adv{font-weight:700;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ad .meta{padding:0 12px;color:#777;font-size:12px}
  .ad img{width:100%;aspect-ratio:1/1;object-fit:cover;background:#eee;display:block;margin-top:8px}
  .ad .noimg{aspect-ratio:1/1;display:grid;place-items:center;background:#f2f2ef;color:#999;margin-top:8px;font-size:12px}
  .ad .copy{padding:10px 12px;font-size:13px;color:#333;flex:1;white-space:pre-line;max-height:9.5em;overflow:hidden}
  .ad .foot{display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:8px 12px 12px;border-top:1px solid #f0f0ee}
  .tag{font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;background:#eee}
  .t-Scaled{background:#e8e3ff;color:#4b36c9}.t-Long-running{background:#e3f4e8;color:#1d7a3a}.t-Rising{background:#fff1dc;color:#9a5a00}.t-Sustained{background:#e2eefc;color:#1f4f9a}
  .ad .foot a{margin-left:auto;font-size:12px;color:#111}
  .sc{display:flex;gap:10px;padding:0 12px 8px;font-size:11px;color:#666}
</style></head><body>
<header><h1>Ferum AI · Trending ads</h1><a href="/admin">← Back to panel</a></header>
<main>
  <div class="tabs" id="tabs"></div>
  <div class="bar">
    <label class="muted">Sort by <select id="sort">
      <option value="best">Best performing</option><option value="impressions">Top impressions</option>
      <option value="rising">Rising momentum</option><option value="sustained">Sustained performance</option></select></label>
    <label class="muted">Media <select id="media"><option value="">All</option><option value="video">Video</option><option value="image">Image</option><option value="carousel">Carousel</option></select></label>
    <button class="btn" id="scan">Scan this category now</button><button class="btn ghost" id="scanAll">Scan all</button>
    <span class="muted" id="info"></span>
  </div>
  <div class="how">
    <div><b>Best performing</b>Our default: half placement, a quarter momentum, a quarter staying power.</div>
    <div><b>Top impressions</b>Where Meta places the ad in its own impressions order, as a share of the whole scan.</div>
    <div><b>Rising momentum</b>Places gained since the scan about 7 days earlier, counted only for ads now in the top 40%.</div>
    <div><b>Sustained performance</b>Share of the last 30 days' scans in which the ad stayed in the top 40%.</div>
  </div>
  <section class="strat" id="strat"></section>
  <p class="muted" id="count"></p>
  <div class="grid" id="grid"></div>
</main>
<script>
(function(){
  var S={cat:"",sort:"best",media:""},$=function(i){return document.getElementById(i);};
  function el(t,c,txt){var e=document.createElement(t);if(c)e.className=c;if(txt!=null)e.textContent=String(txt);return e;}
  function get(p){return fetch(p,{credentials:"same-origin",cache:"no-store"}).then(function(r){if(r.status===401){location.href="/admin/login";throw 0;}return r.json();});}
  function post(p,b){return fetch(p,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(function(r){return r.json();});}
  function list(title,rows,fmt){var w=el("div");w.appendChild(el("h3",null,title));var ol=el("ol");(rows||[]).forEach(function(r){ol.appendChild(el("li",null,fmt(r)));});if(!(rows||[]).length)ol.appendChild(el("li","muted","—"));w.appendChild(ol);return w;}
  function kpi(v,l){var d=el("div");d.appendChild(el("b",null,v));d.appendChild(el("span","muted",l));return d;}
  function render(d){
    var tabs=$("tabs");tabs.textContent="";
    d.categories.forEach(function(c){var b=el("button",c.key===d.cat.key?"on":"",c.label);b.title='Search phrase: "'+c.query+'"';b.onclick=function(){S.cat=c.key;load();};tabs.appendChild(b);});
    S.cat=d.cat.key;
    $("info").textContent=d.latest?("Last scan "+new Date(d.latest.at).toLocaleString()+" · "+d.latest.n+" ads read"+(d.latest.total?" of ~"+d.latest.total.toLocaleString()+" live":"")+" · "+d.history.days+" day"+(d.history.days===1?"":"s")+" of history"):"Not scanned yet. Press Scan.";
    var s=$("strat");s.textContent="";
    s.appendChild(el("h2",null,"What the leaders have in common · "+d.cat.label));
    if(!d.strategy){s.appendChild(el("p","muted","No data yet."));}
    else{var st=d.strategy,k=el("div","kpis");
      k.appendChild(kpi(st.formats.video+"% / "+st.formats.image+"% / "+st.formats.carousel+"%","video / image / carousel"));
      k.appendChild(kpi(st.medianPrimaryText!=null?st.medianPrimaryText+" chars":"—","typical main text"));
      k.appendChild(kpi(st.withNumber+"%","use a $ amount or %"));
      k.appendChild(kpi(st.questions+"%","open with a question"));
      k.appendChild(kpi(st.scaled+"%","scaled (many copies)"));
      k.appendChild(kpi(st.longRunning+"%","running 30+ days"));
      s.appendChild(k);
      var L=el("div","lists");
      L.appendChild(list("Buttons",st.ctas,function(r){return r[0]+" · "+r[1];}));
      L.appendChild(list("Advertisers in the top 100",st.advertisers,function(r){return r[0]+" · "+r[1]+" ads";}));
      L.appendChild(list("Landing sites",st.landingSites,function(r){return (r[0]||"(none)")+" · "+r[1];}));
      L.appendChild(list("Phrases that keep coming back",st.phrases,function(r){return "“"+r[0]+"” · "+r[1]+" ads";}));
      s.appendChild(L);
      s.appendChild(el("p","muted","Based on the top "+st.based_on+" ads by Best performing."+(d.history.days<7?" Momentum and Sustained need about a week of daily scans to mean much.":"")));}
    $("count").textContent="Showing "+d.shown+" of "+d.matching+" ads.";
    var g=$("grid");g.textContent="";
    d.ads.forEach(function(a,i){
      var c=el("article","ad"),t=el("div","top");t.appendChild(el("span","rk","#"+a.rank));t.appendChild(el("span","adv",a.advertiser));c.appendChild(t);
      c.appendChild(el("div","meta",(a.start?"Since "+a.start:"")+(a.liveDays!=null?" · "+a.liveDays+" days live":"")+" · "+a.media+(a.dup>1?" · "+a.dup+" copies":"")));
      if(a.img){var im=el("img");im.loading="lazy";im.referrerPolicy="no-referrer";im.alt="";im.src=a.img;im.onerror=function(){var n=el("div","noimg","Preview expired, open it on Meta");im.replaceWith(n);};c.appendChild(im);} else c.appendChild(el("div","noimg","No preview"));
      c.appendChild(el("div","copy",(a.copy||[]).join("\\n")));
      var sc=el("div","sc");sc.appendChild(el("span",null,"Best "+Math.round(a.scores.best*100)));sc.appendChild(el("span",null,"Placement "+Math.round(a.scores.impressions*100)));sc.appendChild(el("span",null,"Rise +"+Math.round(a.scores.rising*100)));sc.appendChild(el("span",null,"Held "+Math.round(a.scores.sustained*100)+"%"));c.appendChild(sc);
      var f=el("div","foot");(a.tags||[]).forEach(function(tg){f.appendChild(el("span","tag t-"+tg,tg));});if(a.cta)f.appendChild(el("span","tag",a.cta));
      var l=el("a",null,"View on Meta ↗");l.href=a.link;l.target="_blank";l.rel="noopener noreferrer";f.appendChild(l);c.appendChild(f);g.appendChild(c);
    });
  }
  function load(){var q="?cat="+encodeURIComponent(S.cat)+"&sort="+S.sort+"&media="+S.media;get("/api/admin/trends"+q).then(render).catch(function(){});}
  function status(){get("/api/admin/trends/status").then(function(d){var i=$("info");if(!d.ok){i.className="muted err";i.textContent=d.error;return;}
    if(d.running){i.className="muted";i.textContent="Scanning "+d.running.key+"… "+(d.queue.length?d.queue.length+" more queued":"");setTimeout(status,8000);} else {i.className="muted";load();}}).catch(function(){});}
  function scan(all){post("/api/admin/trends/scan",all?{all:true}:{cat:S.cat}).then(function(d){if(!d.ok){$("info").className="muted err";$("info").textContent=d.error;return;}$("info").textContent="Scan started. A category takes about 2 minutes.";setTimeout(status,4000);});}
  $("sort").onchange=function(){S.sort=this.value;load();};
  $("media").onchange=function(){S.media=this.value;load();};
  $("scan").onclick=function(){scan(false);};$("scanAll").onclick=function(){scan(true);};
  load();status();
})();
</script></body></html>`;
