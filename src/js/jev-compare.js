/* Jev compare panel (admin → Insights → Ads & creatives). Loaded by the admin page; owns #jevBody.

   Two modes: compare 2-6 ad images ("which creative will work better") or 2-4 videos ("which video will get
   more sales"). Everything Jev needs is prepared here in the browser, so the server needs no image library:
     images  -> re-drawn on a canvas as JPEG, longest side <= 1024 px, shortest >= 280 px (Jev's limits);
     videos  -> about six frames (opening, 1.5 s, the 3-second hook, middle, three-quarters, the ending)
                taken with <video> + canvas, longest side <= 768 px, sent with their times.
   The server (src/server/jev-compare.js) asks Jev and stores each comparison with small thumbnails. */
(function () {
  "use strict";
  var S = { mode: "image", items: [], data: null, busy: false, status: "", error: "", view: null, mountedOn: null, ctxDirty: false };
  var IMG_MAX = 1024, FRAME_MAX = 768, MIN_SIDE = 280;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function pct(x) { return x == null ? "—" : Math.round(x * 100) + "%"; }
  function api(path, body) {
    var opt = { credentials: "same-origin", cache: "no-store" };
    if (body !== undefined) { opt.method = "POST"; opt.headers = { "Content-Type": "application/json" }; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) { if (r.status === 401) { location.href = "/admin/login"; throw new Error("signed out"); } return r.json(); });
  }

  /* ---------- picture preparation ---------- */
  function fitSize(w, h, maxSide) {
    var s = Math.min(1, maxSide / Math.max(w, h));
    if (Math.min(w, h) * s < MIN_SIDE) s = MIN_SIDE / Math.min(w, h);          // small pictures are scaled up to Jev's minimum
    if (Math.max(w, h) * s > 1568) s = 1568 / Math.max(w, h);                   // extreme shapes: the long side wins
    return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
  }
  function toJpeg(source, w, h, maxSide) {
    var d = fitSize(w, h, maxSide), c = document.createElement("canvas");
    c.width = d.w; c.height = d.h;
    var g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, d.w, d.h); g.drawImage(source, 0, 0, d.w, d.h);
    var url = c.toDataURL("image/jpeg", 0.82);
    return { url: url, b64: url.slice(url.indexOf(",") + 1), format: "jpeg" };
  }
  function prepImage(file) {
    return createImageBitmap(file).then(function (bmp) {
      var f = toJpeg(bmp, bmp.width, bmp.height, IMG_MAX);
      return { kind: "image", name: baseName(file.name), caption: "", duration: null, frames: [{ t: 0, b64: f.b64, format: f.format, url: f.url }] };
    }, function () { throw new Error("Can't read " + file.name + ". Use JPEG, PNG or WebP."); });
  }
  function frameTimes(d) {
    if (!isFinite(d) || d <= 0) return [0];
    if (d < 4) return [0.2, d / 2, Math.max(0, d - 0.2)];
    var ts = [0.3, 1.5, 3, d * 0.5, d * 0.75, d - 0.4], out = [];
    ts.sort(function (a, b) { return a - b; }).forEach(function (t) {
      t = Math.max(0, Math.min(d - 0.1, t));
      if (!out.length || t - out[out.length - 1] >= 0.4) out.push(Math.round(t * 10) / 10);
    });
    return out;
  }
  function prepVideo(file) {
    return new Promise(function (resolve, reject) {
      var v = document.createElement("video"), src = URL.createObjectURL(file), done = false;
      var fail = function (msg) { if (done) return; done = true; URL.revokeObjectURL(src); reject(new Error(msg)); };
      v.muted = true; v.playsInline = true; v.preload = "auto";
      var timer = setTimeout(function () { fail("Timed out reading " + file.name + "."); }, 30000);
      v.onerror = function () { clearTimeout(timer); fail("This browser can't play " + file.name + ". Export it as MP4 (H.264)."); };
      var started = false;
      v.onloadeddata = function () {
        if (started) return;
        /* Screen and browser recordings (WebM) often report no length until the end has been seeked to once;
           without it only the first frame could be taken. Ask for the end, read the length, then begin. */
        if (!isFinite(v.duration)) {
          var probe = function () { if (isFinite(v.duration)) { v.removeEventListener("durationchange", probe); v.removeEventListener("timeupdate", probe); begin(); } };
          v.addEventListener("durationchange", probe); v.addEventListener("timeupdate", probe);
          setTimeout(function () { v.removeEventListener("durationchange", probe); v.removeEventListener("timeupdate", probe); begin(); }, 5000);
          v.currentTime = 1e7;
          return;
        }
        begin();
      };
      var begin = function () {
        if (started) return; started = true;
        var d = v.duration, times = frameTimes(d), frames = [], i = 0;
        if (!v.videoWidth) { clearTimeout(timer); return fail("No picture in " + file.name + "."); }
        var next = function () {
          if (i >= times.length) {
            clearTimeout(timer); done = true; URL.revokeObjectURL(src);
            return resolve({ kind: "video", name: baseName(file.name), caption: "", duration: isFinite(d) ? Math.round(d * 10) / 10 : null, frames: frames });
          }
          var t = times[i], settled = false;
          var grab = function () {
            if (settled) return; settled = true; v.removeEventListener("seeked", grab);
            try { var f = toJpeg(v, v.videoWidth, v.videoHeight, FRAME_MAX); frames.push({ t: t, b64: f.b64, format: f.format, url: f.url }); }
            catch (e) { clearTimeout(timer); return fail("Couldn't capture a frame from " + file.name + "."); }
            i++; next();
          };
          v.addEventListener("seeked", grab);
          setTimeout(grab, 4000);              // some files never fire "seeked" for the exact time; take what is shown
          v.currentTime = t;
        };
        next();
      };
      v.src = src;
    });
  }
  function baseName(n) { return String(n || "").replace(/\.[a-z0-9]+$/i, "").slice(0, 80); }

  /* ---------- data ---------- */
  function load() {
    return api("/api/admin/jev/compare/runs").then(function (d) {
      if (!d || !d.ok) return;
      S.data = d;
      if (!S.view && d.runs && d.runs.length) S.view = d.runs[0];
      render();
    }).catch(function () {});
  }
  function limits() { return (S.data && S.data.limits && S.data.limits[S.mode]) || { min: 2, max: S.mode === "image" ? 6 : 4 }; }

  function addFiles(files) {
    var lim = limits(), list = Array.prototype.slice.call(files || []);
    var room = lim.max - S.items.length;
    if (room <= 0) { S.error = "You can compare up to " + lim.max + " at a time."; render(); return; }
    if (list.length > room) { S.error = "Only the first " + room + " were added (" + lim.max + " at most)."; list = list.slice(0, room); } else S.error = "";
    S.busy = true; S.status = S.mode === "video" ? "Taking frames from the videos…" : "Preparing images…"; render();
    var p = Promise.resolve();
    list.forEach(function (f) {
      p = p.then(function () { return (S.mode === "video" ? prepVideo(f) : prepImage(f)).then(function (it) { S.items.push(it); render(); }, function (e) { S.error = e.message; }); });
    });
    p.then(function () { S.busy = false; S.status = ""; render(); });
  }

  function readCtx() {
    return { product: ($("jvcProduct") || {}).value || "", audience: ($("jvcAudience") || {}).value || "",
      notes: ($("jvcNotes") || {}).value || "", useNotes: !!($("jvcUseNotes") || {}).checked };
  }
  function syncInputs() {
    S.items.forEach(function (it, i) {
      var n = $("jvcName" + i), c = $("jvcCap" + i);
      if (n) it.name = n.value; if (c) it.caption = c.value;
    });
  }
  function compare() {
    syncInputs();
    var lim = limits(), ctx = readCtx();
    if (S.items.length < lim.min) { S.error = "Add at least " + lim.min + "."; render(); return; }
    S.busy = true; S.error = ""; S.status = "Jev is looking at " + S.items.length + (S.mode === "video" ? " videos" : " images") + "… this can take up to a minute."; render();
    api("/api/admin/jev/compare/context", { product: ctx.product, audience: ctx.audience, notes: ctx.notes }).catch(function () {});
    api("/api/admin/jev/compare", {
      kind: S.mode, context: ctx,
      items: S.items.map(function (it) { return { name: it.name, caption: it.caption, duration: it.duration, frames: it.frames.map(function (f) { return { t: f.t, b64: f.b64, format: f.format }; }) }; }),
    }).then(function (d) {
      S.busy = false; S.status = "";
      if (!d || !d.ok) { S.error = (d && d.error) || "Jev could not answer."; render(); return; }
      S.items = []; S.view = d.run; load();
    }).catch(function (e) { S.busy = false; S.status = ""; S.error = "Network error: " + e.message; render(); });
  }
  function saveKey() {
    var k = (($("jvcKey") || {}).value || "").trim();
    api("/api/admin/jev/key", { key: k }).then(function (d) {
      if (!d || !d.ok) { S.error = (d && d.error) || "Couldn't save the key."; render(); return; }
      S.error = ""; load();
    });
  }
  function delRun(id) {
    if (!confirm("Delete this comparison?")) return;
    api("/api/admin/jev/compare/delete", { id: id }).then(function () { if (S.view && S.view.id === id) S.view = null; load(); });
  }

  /* ---------- rendering ---------- */
  var DIM_LABEL = { stop: "Scroll-stop", clarity: "Clarity", trust: "Trust", fit: "Audience fit", hook: "Hook (first 3 s)", cta: "Call to action" };
  function bar(v) { var w = v == null ? 0 : Math.round(v * 100); return '<span class="jvc-bar"><i style="width:' + w + '%"></i></span><span class="jvc-num">' + (v == null ? "—" : w) + "</span>"; }
  function thumb(run, key, frame) { return "/api/admin/jev/compare/thumb?id=" + encodeURIComponent(run.id + "_" + key + (run.kind === "video" ? "_" + frame : "")); }

  function renderResult(run) {
    var r = run.result || {}, items = {}, top = (r.ranking || [])[0];
    (run.items || []).forEach(function (it) { items[it.key] = it; });
    var head = '<div class="jvc-head"><div><b>Jev’s pick: ' + esc(top ? top.name : "—") + "</b> "
      + '<span class="jvc-muted">' + (run.kind === "video" ? "most sales of these videos" : "works best of these creatives")
      + (r.bestConfidence != null ? " · Jev’s confidence " + pct(r.bestConfidence) : "") + "</span></div>"
      + '<div class="jvc-muted">' + esc(new Date(run.at).toLocaleString()) + (run.model ? " · " + esc(run.model) : "")
      + (r.framesPerVideo ? " · used " + r.framesPerVideo + " frames per video" : "")
      + ' · <a href="#" data-del="' + esc(run.id) + '">delete</a></div></div>';
    var cards = (r.ranking || []).map(function (x) {
      var it = items[x.key] || {}, pics;
      if (run.kind === "video") {
        pics = '<div class="jvc-strip">' + (it.frames || []).map(function (t, j) {
          return '<figure><img src="' + esc(thumb(run, x.key, j)) + '" alt="" loading="lazy"><figcaption>' + t + " s</figcaption></figure>"; }).join("") + "</div>";
      } else pics = '<img class="jvc-pic" src="' + esc(thumb(run, x.key, 0)) + '" alt="" loading="lazy">';
      var dims = Object.keys(x.scores || {}).map(function (k) { return '<div class="jvc-dim"><span>' + esc(DIM_LABEL[k] || k) + "</span>" + bar(x.scores[k].value) + "</div>"; }).join("");
      return '<div class="jvc-card' + (x.rank === 1 ? " win" : "") + '"><div class="jvc-rank">#' + x.rank + "</div>" + pics
        + '<div class="jvc-body"><div class="jvc-name">' + esc(x.name) + (x.rank === 1 ? ' <span class="jvc-badge">Jev’s pick</span>' : "") + "</div>"
        + '<div class="jvc-big"><b>' + pct(x.pBest) + '</b> chance it’s the best <span class="jvc-muted">· worth a test budget: ' + pct(x.worth) + "</span></div>"
        + '<div class="jvc-dim total"><span>Overall score</span>' + bar(x.composite) + "</div>" + dims
        + (it.caption ? '<div class="jvc-cap">“' + esc(it.caption) + "”</div>" : "") + "</div></div>";
    }).join("");
    return '<div class="jvc-result">' + head + '<div class="jvc-cards">' + cards + "</div>"
      + '<p class="jvc-note">How to read this: the order and the % come from Jev comparing them directly; the bars are Jev’s separate 0–100 scores for each part of the ad.'
      + " TypeSafe still calls Jev’s picture reading a preview, so use it to choose what to test first. Run the top two with a small budget and let real orders decide.</p></div>";
  }

  function render() {
    var body = $("jevBody"); if (!body) return;
    S.mountedOn = body;
    var d = S.data;
    if (!d) { body.innerHTML = '<p class="jvc-muted">Loading…</p>'; return; }
    syncInputs();
    if ($("jvcProduct")) S.ctx = readCtx();          // keep what was typed across redraws
    var ctx = S.ctx || d.context || {}, lim = limits(), h = "";
    if (!d.keySet) {
      h += '<div class="jvc-key"><b>Paste your TypeSafe (Jev) API key to start.</b> It’s stored on the server and never shown again.'
        + '<div class="jvc-row"><input id="jvcKey" type="password" autocomplete="off" placeholder="apikey_…"><button class="jvc-btn" data-act="key">Save key</button></div></div>';
    }
    h += '<div class="jvc-tabs"><button data-mode="image" class="' + (S.mode === "image" ? "on" : "") + '">Which creative works better? <small>images</small></button>'
      + '<button data-mode="video" class="' + (S.mode === "video" ? "on" : "") + '">Which video gets more sales? <small>videos</small></button></div>';
    h += '<details class="jvc-ctx"' + (S.ctxOpen ? " open" : "") + '><summary>What you’re selling and to whom <span class="jvc-muted">— ' + esc(String(ctx.product || "").slice(0, 70)) + "…</span></summary>"
      + '<label>Product / offer<input id="jvcProduct" value="' + esc(ctx.product) + '"></label>'
      + '<label>Audience<input id="jvcAudience" value="' + esc(ctx.audience) + '"></label>'
      + '<label>What works in this market <span class="jvc-muted">(from our ad research; edit freely)</span><textarea id="jvcNotes" rows="3">' + esc(ctx.notes) + "</textarea></label>"
      + '<label class="jvc-check"><input type="checkbox" id="jvcUseNotes"' + (ctx.useNotes === false ? "" : " checked") + '> Give Jev these market notes</label></details>';
    var accept = S.mode === "video" ? "video/mp4,video/webm,video/quicktime" : "image/jpeg,image/png,image/webp";
    h += '<div class="jvc-up"><button class="jvc-btn ghost" data-act="pick"' + (S.busy || S.items.length >= lim.max ? " disabled" : "") + ">＋ Add " + (S.mode === "video" ? "videos" : "images")
      + "</button><span class=\"jvc-muted\">" + lim.min + "–" + lim.max + " at a time · " + (S.mode === "video" ? "MP4 works best; Jev sees about 6 frames from each, including the first 3 seconds and the ending" : "JPEG, PNG or WebP")
      + '</span><input type="file" id="jvcFile" accept="' + accept + '" multiple hidden></div>';
    if (S.items.length) {
      h += '<div class="jvc-items">' + S.items.map(function (it, i) {
        var pic = it.kind === "video"
          ? '<div class="jvc-strip small">' + it.frames.map(function (f) { return '<figure><img src="' + f.url + '" alt=""><figcaption>' + f.t + " s</figcaption></figure>"; }).join("") + "</div>"
          : '<img class="jvc-pic" src="' + it.frames[0].url + '" alt="">';
        return '<div class="jvc-item">' + pic + '<div class="jvc-fields"><input id="jvcName' + i + '" value="' + esc(it.name) + '" placeholder="Name">'
          + '<textarea id="jvcCap' + i + '" rows="2" placeholder="Ad text that runs with it (optional)">' + esc(it.caption) + "</textarea>"
          + (it.duration ? '<span class="jvc-muted">' + it.duration + " s video</span>" : "") + '</div><button class="jvc-x" data-rm="' + i + '" title="Remove">✕</button></div>';
      }).join("") + "</div>";
    }
    h += '<div class="jvc-go"><button class="jvc-btn" data-act="go"' + (S.busy || !d.keySet || S.items.length < lim.min ? " disabled" : "") + ">Ask Jev which will win</button>"
      + (S.status ? '<span class="jvc-status">' + esc(S.status) + "</span>" : "") + (S.error ? '<span class="jvc-err">' + esc(S.error) + "</span>" : "") + "</div>";
    if (S.view) h += renderResult(S.view);
    var runs = d.runs || [];
    if (runs.length) {
      h += '<div class="jvc-hist"><b>Earlier comparisons</b>' + runs.map(function (r) {
        var top = r.result && r.result.ranking && r.result.ranking[0];
        return '<button data-run="' + esc(r.id) + '" class="' + (S.view && S.view.id === r.id ? "on" : "") + '">' + esc(new Date(r.at).toLocaleDateString()) + " · "
          + (r.kind === "video" ? "videos" : "images") + " · " + (r.items || []).length + " → " + esc(top ? top.name : "—") + "</button>";
      }).join("") + "</div>";
    }
    body.innerHTML = h;
  }

  function onClick(e) {
    var t = e.target.closest ? e.target.closest("[data-act],[data-mode],[data-rm],[data-run],[data-del]") : null;
    if (!t || !S.mountedOn || !S.mountedOn.contains(t)) return;
    e.preventDefault();
    if (t.getAttribute("data-mode")) { var m = t.getAttribute("data-mode"); if (m !== S.mode) { S.mode = m; S.items = []; S.error = ""; } render(); return; }
    if (t.getAttribute("data-rm") != null) { syncInputs(); S.items.splice(Number(t.getAttribute("data-rm")), 1); render(); return; }
    if (t.getAttribute("data-run")) { var id = t.getAttribute("data-run"); S.view = ((S.data && S.data.runs) || []).filter(function (r) { return r.id === id; })[0] || null; render(); return; }
    if (t.getAttribute("data-del")) { delRun(t.getAttribute("data-del")); return; }
    var act = t.getAttribute("data-act");
    if (act === "pick") { var f = $("jvcFile"); if (f) f.click(); }
    else if (act === "go") compare();
    else if (act === "key") saveKey();
  }
  function onChange(e) {
    if (e.target && e.target.id === "jvcFile") { syncInputs(); addFiles(e.target.files); e.target.value = ""; }
  }
  function onToggle(e) { if (e.target && e.target.classList && e.target.classList.contains("jvc-ctx")) S.ctxOpen = e.target.open; }

  var CSS = [
    ".jvc-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 12px}",
    ".jvc-tabs button{border:1px solid #ddd;background:#fff;border-radius:10px;padding:9px 14px;font:inherit;font-weight:600;cursor:pointer}",
    ".jvc-tabs button small{font-weight:400;color:#777;margin-left:4px}",
    ".jvc-tabs button.on{background:#111;color:#fff;border-color:#111}.jvc-tabs button.on small{color:#ccc}",
    ".jvc-key{background:#fff8e6;border:1px solid #f0d58a;border-radius:10px;padding:12px;margin-bottom:12px}",
    ".jvc-row{display:flex;gap:8px;margin-top:8px}.jvc-row input{flex:1;padding:8px 10px;border:1px solid #ccc;border-radius:8px;font:inherit}",
    ".jvc-ctx{border:1px solid #eee;border-radius:10px;padding:10px 12px;margin-bottom:12px;background:#fafafa}",
    ".jvc-ctx summary{cursor:pointer;font-weight:600}.jvc-ctx label{display:block;margin-top:10px;font-size:13px;font-weight:600}",
    ".jvc-ctx input,.jvc-ctx textarea{display:block;width:100%;margin-top:4px;padding:8px 10px;border:1px solid #ddd;border-radius:8px;font:inherit;font-weight:400;box-sizing:border-box}",
    ".jvc-ctx label.jvc-check{display:flex;gap:8px;align-items:center;font-weight:400}.jvc-ctx label.jvc-check input{width:auto;display:inline;margin:0}",
    ".jvc-up,.jvc-go{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:10px 0}",
    ".jvc-btn{border:0;background:#111;color:#fff;border-radius:10px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer}",
    ".jvc-btn.ghost{background:#fff;color:#111;border:1px dashed #999}.jvc-btn:disabled{opacity:.45;cursor:default}",
    ".jvc-muted{color:#777;font-size:12px;font-weight:400}.jvc-status{color:#555;font-size:13px}.jvc-err{color:#b4452b;font-size:13px}",
    ".jvc-items{display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}",
    ".jvc-item{position:relative;border:1px solid #eee;border-radius:12px;padding:10px;background:#fff;display:grid;gap:8px}",
    ".jvc-item .jvc-pic{width:100%;max-height:220px;object-fit:contain;background:#f4f4f4;border-radius:8px}",
    ".jvc-fields{display:grid;gap:6px}.jvc-fields input,.jvc-fields textarea{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid #ddd;border-radius:8px;font:inherit}",
    ".jvc-x{position:absolute;top:6px;right:6px;border:0;background:#fff;border-radius:50%;width:26px;height:26px;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.2)}",
    ".jvc-strip{display:flex;gap:4px;overflow-x:auto}.jvc-strip figure{margin:0;flex:none;text-align:center}",
    ".jvc-strip img{height:110px;border-radius:6px;background:#f4f4f4;display:block}.jvc-strip.small img{height:72px}",
    ".jvc-strip figcaption{font-size:11px;color:#777}",
    ".jvc-result{margin-top:14px;border-top:1px solid #eee;padding-top:12px}",
    ".jvc-head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}",
    ".jvc-cards{display:grid;gap:10px}",
    ".jvc-card{display:grid;grid-template-columns:34px minmax(140px,240px) 1fr;gap:12px;align-items:start;border:1px solid #eee;border-radius:12px;padding:12px;background:#fff}",
    ".jvc-card.win{border-color:#1d7a3a;box-shadow:0 0 0 2px rgba(29,122,58,.12)}",
    "@media(max-width:720px){.jvc-card{grid-template-columns:28px 1fr}.jvc-card .jvc-body{grid-column:1/-1}}",
    ".jvc-rank{font-weight:800;font-size:18px;color:#999}.jvc-card.win .jvc-rank{color:#1d7a3a}",
    ".jvc-card .jvc-pic{width:100%;max-height:240px;object-fit:contain;background:#f4f4f4;border-radius:8px}",
    ".jvc-name{font-weight:700;margin-bottom:4px}.jvc-badge{background:#e3f4e8;color:#1d7a3a;border-radius:99px;padding:1px 8px;font-size:11px;margin-left:6px}",
    ".jvc-big{margin-bottom:8px}.jvc-big b{font-size:20px}",
    ".jvc-dim{display:grid;grid-template-columns:120px 1fr 32px;gap:8px;align-items:center;font-size:12px;margin:3px 0}",
    ".jvc-dim.total{font-weight:700}.jvc-bar{height:8px;background:#eee;border-radius:99px;overflow:hidden}.jvc-bar i{display:block;height:100%;background:#111}",
    ".jvc-card.win .jvc-bar i{background:#1d7a3a}.jvc-num{text-align:right;font-variant-numeric:tabular-nums}",
    ".jvc-cap{margin-top:6px;font-size:12px;color:#555}",
    ".jvc-note{font-size:12px;color:#666;margin:10px 0 0}",
    ".jvc-hist{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:16px;font-size:12px}",
    ".jvc-hist button{border:1px solid #ddd;background:#fff;border-radius:99px;padding:4px 10px;font:inherit;cursor:pointer}.jvc-hist button.on{border-color:#111}",
  ].join("\n");

  window.jvcMount = function () {
    var body = $("jevBody");
    if (!body || S.mountedOn === body) return;   // the admin calls this every few seconds; draw once
    if (!document.getElementById("jvcStyle")) { var st = document.createElement("style"); st.id = "jvcStyle"; st.textContent = CSS; document.head.appendChild(st); }
    body.addEventListener("click", onClick);
    body.addEventListener("change", onChange);
    body.addEventListener("toggle", onToggle, true);
    render();
    load();
  };
  if (document.getElementById("jevBody") && typeof window.jevMaybeLoad === "function") { try { window.jevMaybeLoad(); } catch (e) {} }
})();
