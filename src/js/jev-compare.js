/* Jev compare panel (admin → Insights → Ads & creatives). Loaded by the admin page; owns #jevBody.

   Two modes: compare 2-6 ad images ("which creative will work better") or 2-10 videos ("which video will get
   more leads"). Two engines judge them side by side: Gemini (each video file is uploaded whole, sound included,
   via /api/admin/jev/compare/upload, then Flash + Gemini Decisions) and Jev (frames + text).
   Everything Jev needs is prepared here in the browser, so the server needs no image library:
     images  -> re-drawn on a canvas as JPEG, longest side <= 1024 px, shortest >= 280 px (Jev's limits);
     videos  -> about six frames (opening, 1.5 s, the 3-second hook, middle, three-quarters, the ending)
                taken with <video> + canvas, longest side <= 768 px, sent with their times.
   The server (src/server/jev-compare.js) asks Jev and stores each comparison with small thumbnails. */
(function () {
  "use strict";
  var S = { mode: "image", items: [], data: null, busy: false, status: "", error: "", view: null, mountedOn: null, ctxDirty: false, engines: { gemini: true, jev: true } };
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
  function limits() { return (S.data && S.data.limits && S.data.limits[S.mode]) || { min: 2, max: S.mode === "image" ? 6 : 10 }; }
  function geminiOn() { return !!(S.data && S.data.geminiKeySet && S.engines.gemini); }
  function jevOn() { return !!(S.data && S.data.keySet && S.engines.jev); }
  /* The whole video file goes to Gemini (sound included); the server passes it straight to Google's Files API. */
  function uploadToGemini(file, it) {
    var max = (S.data && S.data.maxVideoBytes) || 100 * 1048576;
    if (file.size > max) { it.uploadError = "over " + Math.round(max / 1048576) + " MB, Gemini skipped"; return Promise.resolve(it); }
    return fetch("/api/admin/jev/compare/upload", { method: "POST", credentials: "same-origin",
      headers: { "Content-Type": file.type || "video/mp4", "X-File-Name": encodeURIComponent(file.name) }, body: file })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.ok) it.video = { uri: d.video.uri, mime: d.video.mime }; else it.uploadError = (d && d.error) || "upload failed"; return it; },
        function (e) { it.uploadError = "upload failed: " + e.message; return it; });
  }

  function addFiles(files) {
    var lim = limits(), list = Array.prototype.slice.call(files || []);
    var room = lim.max - S.items.length;
    if (room <= 0) { S.error = "You can compare up to " + lim.max + " at a time."; render(); return; }
    if (list.length > room) { S.error = "Only the first " + room + " were added (" + lim.max + " at most)."; list = list.slice(0, room); } else S.error = "";
    S.busy = true; S.status = S.mode === "video" ? "Taking frames from the videos…" : "Preparing images…"; render();
    var p = Promise.resolve();
    list.forEach(function (f) {
      p = p.then(function () {
        return (S.mode === "video" ? prepVideo(f) : prepImage(f)).then(function (it) {
          if (S.mode !== "video" || !geminiOn()) return it;
          S.status = "Uploading " + f.name + " to Gemini (whole video, with sound)…"; render();
          return uploadToGemini(f, it);
        }).then(function (it) { S.items.push(it); S.status = ""; render(); }, function (e) { S.error = e.message; });
      });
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
    var who = [geminiOn() ? "Gemini" : null, jevOn() ? "Jev" : null].filter(Boolean).join(" and ") || "The models";
    S.busy = true; S.error = ""; S.status = who + " are looking at " + S.items.length + (S.mode === "video" ? " videos" : " images") + "… this can take a minute or two."; render();
    api("/api/admin/jev/compare/context", { product: ctx.product, audience: ctx.audience, notes: ctx.notes }).catch(function () {});
    api("/api/admin/jev/compare", {
      kind: S.mode, context: ctx, engines: { gemini: S.engines.gemini, jev: S.engines.jev },
      items: S.items.map(function (it) { return { name: it.name, caption: it.caption, duration: it.duration, video: it.video || null, frames: it.frames.map(function (f) { return { t: f.t, b64: f.b64, format: f.format }; }) }; }),
    }).then(function (d) {
      S.busy = false; S.status = "";
      if (!d || !d.ok) { S.error = (d && d.error) || "The models could not answer."; render(); return; }
      S.items = []; S.view = d.run; load();
    }).catch(function (e) { S.busy = false; S.status = ""; S.error = "Network error: " + e.message; render(); });
  }
  function saveKey(which) {
    var k = ((which === "gemini" ? $("jvcGemKey") : $("jvcKey")) || {}).value || "";
    api(which === "gemini" ? "/api/admin/jev/compare/gemini-key" : "/api/admin/jev/key", { key: k.trim() }).then(function (d) {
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

  var POLICY = {
    personal_attributes: "implies something personal about the viewer", savings_or_price_claim: "promises a saving or price",
    guarantee: "guarantees a result", fake_news_or_fake_ui: "looks like news or a fake app screen",
    government_affiliation: "suggests a government programme", unverifiable_stat: "uses a number we can't back up", sensational_or_shocking: "sensational",
  };
  function money(x) { return x == null ? "—" : x < 0.01 ? "$" + x.toFixed(4) : "$" + x.toFixed(2); }

  /* ---------- per $100: leads (engines' estimate) -> partner clicks -> sales (owner's funnel numbers) ---------- */
  function num(x) { return x == null ? "—" : x === 0 ? "0" : x >= 10 ? String(Math.round(x)) : x >= 1 ? x.toFixed(1) : x >= 0.01 ? x.toFixed(2) : x.toFixed(3); }
  function dollars(x) { return x == null || !isFinite(x) ? "—" : "$" + (x >= 1000 ? Math.round(x).toLocaleString() : x >= 10 ? Math.round(x) : x.toFixed(2)); }
  function funnel() { return (S.data && S.data.funnel) || { clickRate: 0.6, buyRate: 0.05 }; }
  function per100(leads) {
    if (leads == null) return null;
    var f = funnel(), clicks = leads * f.clickRate, sales = clicks * f.buyRate;
    return { leads: leads, clicks: clicks, sales: sales, cpl: leads > 0 ? 100 / leads : null, cps: sales > 0 ? 100 / sales : null };
  }
  function per100Html(x, g, j) {
    var p = per100(x.leadsPer100);
    if (!p) return "";
    var who = [g && g.leads100 ? "Gemini " + num(g.leads100.expected) : null, j && j.leads100 ? "Jev " + num(j.leads100.expected) : null].filter(Boolean).join(" · ");
    return '<div class="jvc-100"><div class="jvc-100t">What $100 of ads might bring <span class="jvc-muted">(estimate)</span></div>'
      + '<div class="jvc-flow"><span><b>$100</b> ad spend</span><i>→</i><span><b>' + num(p.leads) + "</b> fill in the quote form</span><i>→</i>"
      + "<span><b>" + num(p.clicks) + "</b> click through to a partner</span><i>→</i><span class=\"sale\"><b>" + num(p.sales) + "</b> buy a policy</span></div>"
      + '<div class="jvc-100s">In other words: each lead costs about <b>' + dollars(p.cpl) + "</b>, and you would spend about <b>" + dollars(p.cps) + "</b> in ads for each policy sold.</div>"
      + (x.leadsRange ? '<div class="jvc-100s">These are averages. Likely range: <b>' + x.leadsRange.low + "–" + x.leadsRange.high + (x.leadsRange.highOpen ? "+" : "")
        + "</b> leads per $100, so treat the numbers above as a rough guide, not a promise.</div>" : "")
      + '<div class="jvc-muted">Leads: ' + esc(who) + " (the models' guess for ads like this). Clicks and sales use your funnel numbers above the results.</div></div>";
  }
  /* ---------- confidence + ad plan (owner, 15 Nov 2026: "run ads based on a confidence score") ----------
     Confidence = how much the two judges agree and how sure they are. It is NOT the chance the ad succeeds.
       30%  both estimate a similar number of leads per $100 (smaller / larger)
       20%  both give a similar "worth testing" answer
       20%  both put it at the same place in the ranking
       30%  the leads answer is focused on a narrow range (1 - spread)
     With only one judge it is scaled down to 60% of that: one opinion is never high confidence. */
  var BANDS = ["under_1", "1_to_2", "2_to_4", "4_to_7", "7_to_12", "12_plus"];
  function confidence(x, g, j) {
    var parts = [], add = function (w, v) { if (v != null && isFinite(v)) parts.push([w, Math.max(0, Math.min(1, v))]); };
    var gl = g && g.leads100, jl = j && j.leads100;
    if (gl && jl && gl.expected > 0 && jl.expected > 0) add(0.3, Math.min(gl.expected, jl.expected) / Math.max(gl.expected, jl.expected));
    if (g && j && g.worth != null && j.worth != null) add(0.2, 1 - Math.abs(g.worth - j.worth));
    if (x.geminiRank != null && x.jevRank != null) add(0.2, x.geminiRank === x.jevRank ? 1 : Math.abs(x.geminiRank - x.jevRank) === 1 ? 0.5 : 0);
    var ds = [gl, jl].filter(Boolean).map(function (l) { return l.probabilities || {}; });
    if (ds.length) {
      var h = 0;
      BANDS.forEach(function (b) { var p = ds.reduce(function (a, d) { return a + (Number(d[b]) || 0); }, 0) / ds.length; if (p > 0) h -= p * Math.log(p); });
      add(0.3, 1 - h / Math.log(BANDS.length));
    }
    if (!parts.length) return null;
    var wt = parts.reduce(function (a, p) { return a + p[0]; }, 0), v = parts.reduce(function (a, p) { return a + p[0] * p[1]; }, 0) / wt;
    var single = !(g && j);
    var score = Math.round(v * (single ? 0.6 : 1) * 100);
    return { score: score, label: score >= 70 ? "High" : score >= 45 ? "Medium" : "Low", single: single };
  }
  function confChip(c) {
    if (!c) return "";
    return '<span class="jvc-conf ' + c.label.toLowerCase() + '" title="How much Gemini and Jev agree and how sure they are. Not the chance the ad succeeds.">Confidence ' + c.score + " · " + c.label + "</span>";
  }
  function testBudget() { var v = 300; try { v = Number(localStorage.getItem("jvc_budget")) || 300; } catch (e) {} return Math.max(20, Math.min(100000, v)); }
  /* Who gets money: policy-risky ads are fixed first; the top 3 by combined vote are tested; the rest wait.
     A high-confidence strong pick gets half the budget; otherwise the budget is split evenly so real leads decide. */
  function adPlan(r, E) {
    var byKey = function (sum, k) { return sum ? (sum.ranking || []).filter(function (y) { return y.key === k; })[0] : null; };
    var rows = (r.ranking || []).map(function (x) {
      var g = byKey(E.gemini, x.key), j = byKey(E.jev, x.key);
      return { x: x, c: confidence(x, g, j), risky: x.policyRisk != null && x.policyRisk >= 0.5 };
    });
    var test = rows.filter(function (o) { return !o.risky; }).slice(0, 3);
    var B = testBudget(), lead = test[0];
    var concentrate = !!(lead && r.strong && lead.c && lead.c.score >= 70 && test.length > 1);
    test.forEach(function (o, i) {
      o.budget = concentrate ? (i === 0 ? B * 0.5 : B * 0.5 / (test.length - 1)) : B / test.length;
      o.budget = Math.round(o.budget / 5) * 5;
      o.action = concentrate && i === 0 ? "Run: main budget" : "Test small";
    });
    rows.forEach(function (o) { if (o.risky) o.action = "Fix first"; else if (o.budget == null) o.action = "Hold"; });
    return { rows: rows, budget: B, concentrate: concentrate };
  }
  function planHtml(r, E) {
    var P = adPlan(r, E);
    if (!P.rows.some(function (o) { return o.x.leadsPer100 != null; })) return "";
    var body = P.rows.map(function (o) {
      var x = o.x, l = x.leadsPer100, rg = x.leadsRange, b = o.budget, cpl = l > 0 ? 100 / l : null;
      var exp = b && l != null ? num(l * b / 100) + " leads" + (rg ? ' <span class="jvc-muted">(' + num(rg.low * b / 100) + "–" + num(rg.high * b / 100) + (rg.highOpen ? "+" : "") + ")</span>" : "") : "—";
      var stop = b && cpl ? "Spends " + dollars(Math.min(b, Math.max(30, cpl * 3))) + " with no lead" : "—";
      var why = o.action === "Fix first" ? "Meta would likely reject or limit it (" + pct(x.policyRisk) + " risk). Change it, then compare again."
        : o.action === "Hold" ? "Ranked below the top 3. Keep it for the next round." : "";
      return "<tr><td><b>" + esc(x.name) + "</b>" + (why ? '<div class="jvc-muted">' + esc(why) + "</div>" : "") + "</td>"
        + '<td><span class="jvc-act ' + (o.action === "Fix first" ? "fix" : o.action === "Hold" ? "hold" : o.action.indexOf("Run") === 0 ? "run" : "test") + '">' + esc(o.action) + "</span></td>"
        + "<td>" + (o.c ? confChip(o.c) : "—") + "</td><td><b>" + (b ? dollars(b) : "$0") + "</b></td><td>" + exp + "</td><td>" + stop + "</td></tr>";
    }).join("");
    var lowAll = P.rows.every(function (o) { return !o.c || o.c.score < 45; });
    return '<div class="jvc-plan"><div class="jvc-plan-h"><b>Ad plan</b> for a test budget of $<input id="jvcBudget" type="number" min="20" step="10" value="' + P.budget + '"></div>'
      + '<div class="jvc-tw"><table><thead><tr><th>Ad</th><th>What to do</th><th>Confidence</th><th>Budget</th><th>Leads you might get</th><th>Turn it off if it…</th></tr></thead><tbody>' + body + "</tbody></table></div>"
      + '<ul class="jvc-plan-n">'
      + "<li><b>Confidence</b> (0–100) shows how much Gemini and Jev agree and how sure they are: High 70+, Medium 45–69, Low under 45. It is <b>not</b> the chance an ad will work.</li>"
      + "<li>" + (P.concentrate ? "Both judges clearly favour the top ad, so it gets half the budget and the others share the rest."
        : "The judges aren’t sure enough to back one ad, so the budget is split evenly. Let real leads pick the winner.") + "</li>"
      + "<li>After the test, move the money to whichever ad got the <b>lowest real cost per lead</b>, whatever the prediction said. Real results always beat these guesses.</li>"
      + (lowAll ? "<li><b>All confidence is low:</b> treat this run as a coin toss between the top ads and keep budgets small.</li>" : "")
      + "</ul></div>";
  }

  function funnelBox() {
    var f = funnel(), s = (S.data && S.data.site) || { leads: 0, clicks: 0 };
    var own = s.leads ? s.clicks + " partner click" + (s.clicks === 1 ? "" : "s") + " from " + s.leads + " lead" + (s.leads === 1 ? "" : "s") + " (" + Math.round(s.clicks / s.leads * 100) + "%)"
      + (s.leads < 20 ? ", too few to trust yet" : "") : "no leads yet";
    return '<div class="jvc-funnel"><b>How “sales per $100” is worked out</b>'
      + '<p class="jvc-muted">A sale means someone goes from our site to a partner and buys a policy there. We can’t see those purchases yet (partners would have to report them back), so this is three steps multiplied together:</p>'
      + "<ol><li><b>Leads per $100</b>: Gemini and Jev each estimate how many people will fill in the quote form for $100 of Meta ads with this creative. This is their guess based on how ads like it usually do, not your own results.</li>"
      + '<li><b>Of those leads, how many click a partner offer?</b> <input id="jvcClick" type="number" min="0" max="500" step="1" value="' + Math.round(f.clickRate * 100) + '">% <span class="jvc-muted">Your site so far: ' + esc(own) + ".</span></li>"
      + '<li><b>Of those partner clicks, how many buy a policy?</b> <input id="jvcBuy" type="number" min="0" max="100" step="0.5" value="' + (Math.round(f.buyRate * 1000) / 10) + '">% <span class="jvc-muted">Ask your affiliate network for its conversion rate and put it here.</span></li></ol>'
      + '<div class="jvc-row" style="margin-top:4px"><button class="jvc-btn" data-act="funnel">Save these numbers</button>'
      + (f.custom ? '<button class="jvc-btn ghost" data-act="funnelreset">Back to defaults</button>' : '<span class="jvc-muted" style="align-self:center">Using defaults (60% and 5%) until you change them.</span>') + "</div></div>";
  }
  function saveFunnel(reset) {
    var c = Number(($("jvcClick") || {}).value), b = Number(($("jvcBuy") || {}).value);
    api("/api/admin/jev/compare/funnel", reset ? { reset: true } : { clickRate: c / 100, buyRate: b / 100 }).then(function (d) {
      if (!d || !d.ok) { S.error = (d && d.error) || "Couldn't save."; render(); return; }
      S.error = ""; S.data.funnel = d.funnel; render();
    });
  }
  function pics(run, key, it) {
    if (run.kind === "video") return '<div class="jvc-strip">' + (it.frames || []).map(function (t, j) {
      return '<figure><img src="' + esc(thumb(run, key, j)) + '" alt="" loading="lazy"><figcaption>' + t + " s</figcaption></figure>"; }).join("") + "</div>";
    return '<img class="jvc-pic" src="' + esc(thumb(run, key, 0)) + '" alt="" loading="lazy">';
  }

  /* Two-engine result (runs from 14 Nov 2026 on): combined ranking, each engine's view, policy risk, cost. */
  function renderBoth(run) {
    var r = run.result, E = r.engines || {}, items = {}, byKey = function (sum, k) { return sum ? (sum.ranking || []).filter(function (x) { return x.key === k; })[0] : null; };
    (run.items || []).forEach(function (it) { items[it.key] = it; });
    var top = (r.ranking || [])[0], nm = function (k) { return k && items[k] ? items[k].name : "—"; };
    var agree = r.agree === true ? "Gemini and Jev agree." : r.agree === false ? "Gemini picks " + esc(nm(r.geminiTop)) + ", Jev picks " + esc(nm(r.jevTop)) + "." : (E.gemini ? "Gemini only." : "Jev only.");
    var verdict = r.strong
      ? '<div class="jvc-verdict strong"><b>Strong pick: ' + esc(top.name) + ".</b> " + agree + " Still give it a small test budget before scaling.</div>"
      : '<div class="jvc-verdict close"><b>Close call.</b> ' + agree + " Test the top 2–3 with a small budget and let real leads decide.</div>";
    var c = r.cost || {};
    var head = '<div class="jvc-head"><div><b>Pick: ' + esc(top ? top.name : "—") + '</b> <span class="jvc-muted">most leads for the money, of these ' + (run.kind === "video" ? "videos" : "creatives") + "</span></div>"
      + '<div class="jvc-muted">' + esc(new Date(run.at).toLocaleString()) + (run.model ? " · " + esc(run.model) : "")
      + " · cost " + money(c.total) + ' <span title="Gemini Decisions ' + esc(money(c.decisions)) + " · Gemini Flash " + esc(money(c.flash)) + " (estimated rate) · Jev " + esc(money(c.jev)) + '">ⓘ</span>'
      + ' · <a href="#" data-del="' + esc(run.id) + '">delete</a></div></div>';
    var errs = ["gemini", "jev"].map(function (k) { return r.errors && r.errors[k] ? '<div class="jvc-muted">' + (k === "gemini" ? "Gemini" : "Jev") + ": " + esc(r.errors[k]) + "</div>" : ""; }).join("");
    var cards = (r.ranking || []).map(function (x) {
      var it = items[x.key] || {}, g = byKey(E.gemini, x.key), j = byKey(E.jev, x.key), f = g && g.features;
      var eng = '<div class="jvc-eng">'
        + '<div>Combined<br><b>' + pct(x.combined) + "</b> of the vote</div>"
        + (g ? "<div>Gemini<br><b>" + pct(g.pBest) + '</b> best · worth testing ' + pct(g.worth) + "</div>" : "")
        + (j ? "<div>Jev<br><b>" + (j.pBest != null ? pct(j.pBest) + "</b> best" : pct(j.composite) + "</b> score") + " · worth testing " + pct(j.worth) + "</div>" : "")
        + "</div>";
      var risks = (f && f.policy_risks || []).map(function (k) { return POLICY[k] || k; });
      var warn = (x.policyRisk != null && x.policyRisk >= 0.5) || risks.length
        ? '<div class="jvc-warn">⚠ Meta policy risk' + (x.policyRisk != null ? " " + pct(x.policyRisk) : "") + (risks.length ? ": " + esc(risks.join("; ")) : "") + "</div>" : "";
      var sc = (g && g.scores) || (j && j.scores) || {};
      var dims = Object.keys(sc).map(function (k) { return '<div class="jvc-dim"><span>' + esc(DIM_LABEL[k] || k) + "</span>" + bar(sc[k].value) + "</div>"; }).join("");
      var feat = f ? '<details class="jvc-feat"><summary>What Gemini saw</summary>'
        + "<p><b>" + esc((f.format || "").replace(/_/g, " ")) + "</b> · hook: " + esc((f.hook_type || "").replace(/_/g, " ")) + (f.voiceover ? " · voiceover" : "") + (f.captions ? " · captions" : "") + (f.mentions_state ? " · names " + esc(f.mentions_state) : "") + "</p>"
        + (f.hook_text ? "<p>First 3 s: “" + esc(f.hook_text) + "”</p>" : "") + (f.cta_text ? "<p>Call to action: “" + esc(f.cta_text) + "”</p>" : "")
        + (f.main_claim ? "<p>Main claim: " + esc(f.main_claim) + "</p>" : "") + (f.transcript ? '<p class="jvc-muted">' + esc(f.transcript) + "</p>" : "") + "</details>"
        : (g && g.featureError ? '<div class="jvc-muted">Gemini breakdown failed: ' + esc(g.featureError) + "</div>" : "");
      return '<div class="jvc-card' + (x.rank === 1 ? " win" : "") + '"><div class="jvc-rank">#' + x.rank + "</div>" + pics(run, x.key, it)
        + '<div class="jvc-body"><div class="jvc-name">' + esc(x.name) + (x.rank === 1 ? ' <span class="jvc-badge">Pick</span>' : "") + " " + confChip(confidence(x, g, j)) + "</div>"
        + eng + per100Html(x, g, j) + warn + dims + feat + (it.caption ? '<div class="jvc-cap">“' + esc(it.caption) + "”</div>" : "") + "</div></div>";
    }).join("");
    var hasLeads = (r.ranking || []).some(function (x) { return x.leadsPer100 != null; });
    return '<div class="jvc-result">' + head + verdict + errs
      + (hasLeads ? planHtml(r, E) + funnelBox() : '<div class="jvc-muted" style="margin-bottom:8px">This comparison was run before “sales per $100” existed. Run it again to get that estimate.</div>')
      + '<div class="jvc-cards">' + cards + "</div>"
      + '<p class="jvc-note">How to read this: “Combined” averages each judge’s share of the vote. Gemini’s % comes from comparing all of them directly in one go;'
      + (E.jev && E.jev.grouped ? " with more than 4 videos Jev scores them in groups, so its number is a score, not a direct pick;" : "")
      + " bars are separate 0–100 scores for each part of the ad. These are predictions, not results: no model knows your cost per lead before real spend."
      + " Accuracy will be measured once tested ads have real lead numbers.</p></div>";
  }

  function renderResult(run) {
    if (run.result && run.result.engines) return renderBoth(run);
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
    if (!d.geminiKeySet) {
      h += '<div class="jvc-key"><b>Paste a Gemini API key</b> so Gemini can watch the whole video, sound included (Google AI Studio → Get API key). Stored on the server, never shown again.'
        + '<div class="jvc-row"><input id="jvcGemKey" type="password" autocomplete="off" placeholder="AIza…"><button class="jvc-btn" data-act="gemkey">Save Gemini key</button></div></div>';
    }
    if (!d.keySet) {
      h += '<div class="jvc-key"><b>Paste your TypeSafe (Jev) API key</b> for a second opinion beside Gemini. Stored on the server, never shown again.'
        + '<div class="jvc-row"><input id="jvcKey" type="password" autocomplete="off" placeholder="apikey_…"><button class="jvc-btn" data-act="key">Save Jev key</button></div></div>';
    }
    h += '<div class="jvc-tabs"><button data-mode="image" class="' + (S.mode === "image" ? "on" : "") + '">Which creative works better? <small>images</small></button>'
      + '<button data-mode="video" class="' + (S.mode === "video" ? "on" : "") + '">Which video gets more leads? <small>videos</small></button></div>';
    h += '<div class="jvc-engines"><span class="jvc-muted">Judges:</span>'
      + '<label><input type="checkbox" data-engine="gemini"' + (S.engines.gemini ? " checked" : "") + (d.geminiKeySet ? "" : " disabled") + '> Gemini <span class="jvc-muted">' + (d.geminiKeySet ? "watches the full video + sound" : "no key") + '</span></label>'
      + '<label><input type="checkbox" data-engine="jev"' + (S.engines.jev ? " checked" : "") + (d.keySet ? "" : " disabled") + '> Jev <span class="jvc-muted">' + (d.keySet ? "frames + text" : "no key") + "</span></label></div>";
    h += '<details class="jvc-ctx"' + (S.ctxOpen ? " open" : "") + '><summary>What you’re selling and to whom <span class="jvc-muted">— ' + esc(String(ctx.product || "").slice(0, 70)) + "…</span></summary>"
      + '<label>Product / offer<input id="jvcProduct" value="' + esc(ctx.product) + '"></label>'
      + '<label>Audience<input id="jvcAudience" value="' + esc(ctx.audience) + '"></label>'
      + '<label>What works in this market <span class="jvc-muted">(from our ad research; edit freely)</span><textarea id="jvcNotes" rows="3">' + esc(ctx.notes) + "</textarea></label>"
      + '<label class="jvc-check"><input type="checkbox" id="jvcUseNotes"' + (ctx.useNotes === false ? "" : " checked") + '> Give Jev these market notes</label></details>';
    var accept = S.mode === "video" ? "video/mp4,video/webm,video/quicktime" : "image/jpeg,image/png,image/webp";
    h += '<div class="jvc-up"><button class="jvc-btn ghost" data-act="pick"' + (S.busy || S.items.length >= lim.max ? " disabled" : "") + ">＋ Add " + (S.mode === "video" ? "videos" : "images")
      + "</button><span class=\"jvc-muted\">" + lim.min + "–" + lim.max + " at a time · " + (S.mode === "video" ? "MP4 works best (up to 100 MB each); Gemini gets the whole file, Jev about 6 frames including the first 3 seconds and the ending" : "JPEG, PNG or WebP")
      + '</span><input type="file" id="jvcFile" accept="' + accept + '" multiple hidden></div>';
    if (S.items.length) {
      h += '<div class="jvc-items">' + S.items.map(function (it, i) {
        var pic = it.kind === "video"
          ? '<div class="jvc-strip small">' + it.frames.map(function (f) { return '<figure><img src="' + f.url + '" alt=""><figcaption>' + f.t + " s</figcaption></figure>"; }).join("") + "</div>"
          : '<img class="jvc-pic" src="' + it.frames[0].url + '" alt="">';
        return '<div class="jvc-item">' + pic + '<div class="jvc-fields"><input id="jvcName' + i + '" value="' + esc(it.name) + '" placeholder="Name">'
          + '<textarea id="jvcCap' + i + '" rows="2" placeholder="Ad text that runs with it (optional)">' + esc(it.caption) + "</textarea>"
          + (it.duration ? '<span class="jvc-muted">' + it.duration + " s video"
            + (it.video ? " · ✓ uploaded to Gemini" : it.uploadError ? ' · <span class="jvc-err">Gemini: ' + esc(it.uploadError) + "</span>" : "") + "</span>" : "")
          + '</div><button class="jvc-x" data-rm="' + i + '" title="Remove">✕</button></div>';
      }).join("") + "</div>";
    }
    var canRun = geminiOn() || jevOn();
    h += '<div class="jvc-go"><button class="jvc-btn" data-act="go"' + (S.busy || !canRun || S.items.length < lim.min ? " disabled" : "") + ">Predict which will win</button>"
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
    else if (act === "key") saveKey("jev");
    else if (act === "gemkey") saveKey("gemini");
    else if (act === "funnel") saveFunnel(false);
    else if (act === "funnelreset") saveFunnel(true);
  }
  function onChange(e) {
    if (e.target && e.target.id === "jvcFile") { syncInputs(); addFiles(e.target.files); e.target.value = ""; }
    if (e.target && e.target.id === "jvcBudget") {
      var v = Number(e.target.value);
      if (isFinite(v) && v >= 20) { try { localStorage.setItem("jvc_budget", String(Math.round(v))); } catch (er) {} }
      render(); return;
    }
    if (e.target && e.target.getAttribute && e.target.getAttribute("data-engine")) { S.engines[e.target.getAttribute("data-engine")] = e.target.checked; render(); }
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
    ".jvc-engines{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin:0 0 12px;font-size:13px}.jvc-engines label{display:flex;gap:6px;align-items:center}",
    ".jvc-verdict{border-radius:10px;padding:10px 12px;margin-bottom:10px;font-size:13px}.jvc-verdict.strong{background:#e3f4e8;color:#14532d}.jvc-verdict.close{background:#fff8e6;color:#6b4e00}",
    ".jvc-eng{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px;margin:6px 0 8px}",
    ".jvc-eng div{background:#f6f6f6;border-radius:8px;padding:6px 8px;font-size:12px}.jvc-eng b{font-size:15px}",
    ".jvc-warn{background:#fdecea;color:#8a2a17;border-radius:8px;padding:6px 8px;font-size:12px;margin:6px 0}",
    ".jvc-feat{font-size:12px;color:#444;margin-top:6px}.jvc-feat summary{cursor:pointer;color:#777}.jvc-feat p{margin:3px 0}",
    ".jvc-100{background:#f2f8f4;border:1px solid #cfe6d6;border-radius:10px;padding:10px 12px;margin:6px 0 8px;font-size:13px}",
    ".jvc-100t{font-weight:700;margin-bottom:6px}.jvc-100s{margin:6px 0 4px}",
    ".jvc-flow{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.jvc-flow span{background:#fff;border:1px solid #e3ece6;border-radius:8px;padding:5px 9px}",
    ".jvc-flow span b{font-size:16px;margin-right:3px}.jvc-flow span.sale{border-color:#1d7a3a;background:#e3f4e8}.jvc-flow i{font-style:normal;color:#999}",
    ".jvc-conf{display:inline-block;border-radius:99px;padding:1px 9px;font-size:11px;font-weight:700;vertical-align:middle;margin-left:4px;white-space:nowrap}",
    ".jvc-conf.high{background:#e3f4e8;color:#14532d}.jvc-conf.medium{background:#fff4d6;color:#7a5200}.jvc-conf.low{background:#f3f3f3;color:#555}",
    ".jvc-plan{border:2px solid #111;border-radius:12px;padding:12px 14px;margin-bottom:12px;background:#fff;font-size:13px}",
    ".jvc-plan-h{font-size:15px;margin-bottom:8px}.jvc-plan-h input{width:90px;padding:4px 7px;border:1px solid #ccc;border-radius:7px;font:inherit}",
    ".jvc-tw{overflow-x:auto}.jvc-plan table{width:100%;border-collapse:collapse;min-width:640px}",
    ".jvc-plan th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#777;padding:6px 8px;border-bottom:1px solid #eee}",
    ".jvc-plan td{padding:8px;border-bottom:1px solid #f2f2f2;vertical-align:top}",
    ".jvc-act{display:inline-block;border-radius:7px;padding:2px 8px;font-weight:700;font-size:12px;white-space:nowrap}",
    ".jvc-act.run{background:#1d7a3a;color:#fff}.jvc-act.test{background:#e3f4e8;color:#14532d}.jvc-act.hold{background:#f1f1f1;color:#666}.jvc-act.fix{background:#fdecea;color:#8a2a17}",
    ".jvc-plan-n{margin:10px 0 0;padding-left:18px;color:#444}.jvc-plan-n li{margin:4px 0}",
    ".jvc-funnel{border:1px solid #e5e5e5;border-radius:10px;padding:12px 14px;margin-bottom:12px;background:#fcfcfc;font-size:13px}",
    ".jvc-funnel p{margin:4px 0 6px}.jvc-funnel ol{margin:4px 0;padding-left:20px}.jvc-funnel li{margin:6px 0}",
    ".jvc-funnel input{width:70px;padding:5px 7px;border:1px solid #ccc;border-radius:7px;font:inherit;margin:0 2px 0 6px}",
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
