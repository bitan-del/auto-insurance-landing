/* ==========================================================================
   Landing-page platform.
   Pages are stored in the SQLite DB (Litestream-persisted, survives restarts)
   and served live at /p/<slug> — no deploy needed to publish a page. Each
   served page gets a lightweight analytics tracker auto-injected, so builder
   pages show up in the admin Analytics page-dropdown like the hard-coded ones.

   This module is intentionally self-contained: it owns the `pages` table and
   all page logic. server.js just wires routes to these methods.
   ========================================================================== */

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/; // url-safe, 1-80 chars
export const isValidSlug = (s) => SLUG_RE.test(String(s || ""));

// Minimal standalone visit tracker injected into every served page. Mirrors the
// ashwagold tracker: pageview / heartbeat / scroll, posts to /api/track with the
// page path so the page is segmented in admin Analytics.
//
// ⚠️ It shares the site-wide `nh_sid` (it used its own "nh_sid_p" key before 2026-09-24).
// That id is what joins a visit to its session recording, its heat-map taps, its lead and its
// order — on a separate key a builder page's recording could never be tied to the person or
// the ad. A visitor who already had the old key keeps it, so nobody is counted twice. And it
// sends every ad parameter (utm_term / utm_content = ad set / ad name), without which an order
// from a builder page could never show the creative it came through.
const TRACKER = `
<script>(function(){try{
  var sid="";try{sid=localStorage.getItem("nh_sid")||localStorage.getItem("nh_sid_p")||"";}catch(e){}
  if(!sid){sid="nh_"+Date.now().toString(36)+Math.random().toString(36).slice(2,8);}
  try{localStorage.setItem("nh_sid",sid);}catch(e){}
  var q=new URLSearchParams(location.search),maxScroll=0;
  function os(){var h=document.documentElement,d=(h.scrollHeight-h.clientHeight)||1,p=Math.round(((window.scrollY||h.scrollTop||0)/d)*100);if(p>maxScroll)maxScroll=Math.min(100,p);}
  window.addEventListener("scroll",os,{passive:true});os();
  function send(ev,b){var body=JSON.stringify({sessionId:sid,event:ev,scroll:maxScroll,page:location.pathname,referrer:document.referrer||"",ua:navigator.userAgent,screen:{w:screen.width,h:screen.height,dpr:window.devicePixelRatio||1},utm_source:q.get("utm_source")||"",utm_medium:q.get("utm_medium")||"",utm_campaign:q.get("utm_campaign")||"",utm_term:q.get("utm_term")||"",utm_content:q.get("utm_content")||"",fbclid:q.get("fbclid")||"",gclid:q.get("gclid")||"",msclkid:q.get("msclkid")||""});
    try{if(b&&navigator.sendBeacon)navigator.sendBeacon("/api/track",new Blob([body],{type:"application/json"}));else fetch("/api/track",{method:"POST",headers:{"Content-Type":"application/json"},body:body,keepalive:true}).catch(function(){});}catch(e){}}
  send("pageview");
  setInterval(function(){if(document.visibilityState==="visible")send("heartbeat");},25000);
  document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")send("heartbeat");});
  window.addEventListener("pagehide",function(){send("exit",true);});
}catch(e){}})();</script>`;

// Wigzo (marketing automation) — the same one file the hard-coded landing pages
// load from their <head>, so builder pages feed the same visitor/cart data with no
// per-page setup and the org key stays in exactly one place.
const WIGZO = `<script src="/js/wigzo.js" async></script>`;

function injectTracker(html) {
  let h = String(html || "");
  // Wigzo belongs in <head>, but builder output is not guaranteed to be a full
  // document. When there is no head it rides along with the tracker at the end —
  // never prepended, which would land above <!DOCTYPE> and force quirks mode.
  const hasHead = /<\/head>/i.test(h);
  if (hasHead) h = h.replace(/<\/head>/i, WIGZO + "\n</head>");
  const tail = hasHead ? TRACKER : WIGZO + TRACKER;
  if (/<\/body>/i.test(h)) return h.replace(/<\/body>/i, tail + "\n</body>");
  return h + tail;
}

export function createPages(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pages (
    slug TEXT PRIMARY KEY,
    title TEXT,
    html TEXT,
    status TEXT DEFAULT 'draft',
    created_at TEXT,
    updated_at TEXT
  )`);
  // editor_json = the GrapesJS project state, so the visual builder can re-open a page
  // exactly as it was edited (html is the published output). Added via ALTER for existing DBs.
  try { db.exec("ALTER TABLE pages ADD COLUMN editor_json TEXT"); } catch { /* already exists */ }

  const qList = db.prepare("SELECT slug,title,status,created_at,updated_at,length(html) AS size FROM pages ORDER BY updated_at DESC");
  const qGet = db.prepare("SELECT * FROM pages WHERE slug = ?");
  const qInsert = db.prepare("INSERT INTO pages (slug,title,html,status,editor_json,created_at,updated_at) VALUES (:slug,:title,:html,:status,:editor,:t,:t)");
  const qUpdate = db.prepare("UPDATE pages SET title=:title, html=:html, status=:status, editor_json=COALESCE(:editor, editor_json), updated_at=:t WHERE slug=:slug");
  const qSetStatus = db.prepare("UPDATE pages SET status=:status, updated_at=:t WHERE slug=:slug");
  const qDelete = db.prepare("DELETE FROM pages WHERE slug = ?");

  const pubUrl = (slug) => "/p/" + slug;

  return {
    list() {
      return qList.all().map((r) => ({
        slug: r.slug, title: r.title || "", status: r.status || "draft",
        created_at: r.created_at, updated_at: r.updated_at, size: r.size || 0, url: pubUrl(r.slug),
      }));
    },
    get(slug) {
      const r = qGet.get(String(slug || ""));
      if (!r) return null;
      return { slug: r.slug, title: r.title || "", html: r.html || "", status: r.status || "draft",
        editor_json: r.editor_json || "", created_at: r.created_at, updated_at: r.updated_at, url: pubUrl(r.slug) };
    },
    // create or update by slug
    upsert({ slug, title, html, status, editorJson }) {
      slug = String(slug || "").trim().toLowerCase();
      if (!isValidSlug(slug)) throw new Error("invalid slug (use lowercase letters, numbers, hyphens)");
      if (html == null) throw new Error("html required");
      const t = new Date().toISOString();
      const st = status === "published" ? "published" : (status === "draft" ? "draft" : undefined);
      const editor = editorJson != null && editorJson !== "" ? String(editorJson) : null;
      const existing = qGet.get(slug);
      if (existing) {
        qUpdate.run({ slug, title: title != null ? String(title) : (existing.title || ""), html: String(html), status: st || existing.status || "draft", editor, t });
      } else {
        qInsert.run({ slug, title: title != null ? String(title) : "", html: String(html), status: st || "draft", editor, t });
      }
      return { ok: true, slug, url: pubUrl(slug), status: (qGet.get(slug) || {}).status };
    },
    setStatus(slug, status) {
      slug = String(slug || "");
      if (!qGet.get(slug)) throw new Error("not found");
      qSetStatus.run({ slug, status: status === "published" ? "published" : "draft", t: new Date().toISOString() });
      return { ok: true, slug, status };
    },
    remove(slug) {
      slug = String(slug || "");
      if (!qGet.get(slug)) throw new Error("not found");
      qDelete.run(slug);
      return { ok: true };
    },
    // returns the published HTML (tracker injected) for /p/<slug>, or null
    renderPublic(slug) {
      const r = qGet.get(String(slug || ""));
      if (!r || r.status !== "published") return null;
      return injectTracker(r.html || "");
    },
  };
}
