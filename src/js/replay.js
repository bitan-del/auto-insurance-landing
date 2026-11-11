/* Session recordings — Insights → Recordings.
   Records what a visitor sees and does on this page (rrweb) so the admin can watch it back.
   Loaded with `defer` on the landing pages; the ~24KB recorder itself is only fetched once the
   page has finished loading and gone idle, so it never competes with the first screen.

   PRIVACY. Every form field is masked (the recording shows ••• where a name, phone, ZIP code or
   address was typed), and so is any text on the page that repeats something the visitor typed —
   the checkout echoes the name and address back as plain text, which input masking alone would
   miss. Phone-number- and email-shaped text is masked wherever it appears. Iframes (payment,
   video embeds) are not recorded at all.

   Sends a gzipped chunk every 8 seconds and a last one on the way out. The server can answer
   {stop:true} (recordings switched off, or a visit over its cap) and the page stops at once.
   Never runs inside the admin's heat map preview. */
(function () {
  try {
    if (/[?&]nh_heatmap=1/.test(location.search)) return;
    if (navigator.webdriver) return;                                  // headless browsers and bots
    if (!window.fetch || !window.MutationObserver || !window.Promise) return;
    var sid = "";
    try {
      sid = localStorage.getItem("nh_sid") || "";
      if (!sid) { sid = "nh_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem("nh_sid", sid); }
    } catch (e) {}
    var rid = "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    var page = location.pathname.replace(/\/+$/, "") || "/";
    var MAX_MS = 20 * 60 * 1000;                                      // a pageview records at most 20 minutes
    var buf = [], seq = 0, stopped = false, stopFn = null, t0 = Date.now();

    /* What the visitor has typed, so the same words can be masked where the page shows them. */
    var typed = [];
    var scan = function () {
      var out = [];
      var els = document.querySelectorAll("input, textarea");
      for (var i = 0; i < els.length; i++) {
        var v = String(els[i].value || "").trim();
        if (v.length >= 3 && els[i].type !== "radio" && els[i].type !== "checkbox" && els[i].type !== "hidden") out.push(v.toLowerCase());
      }
      typed = out;
    };
    // US numbers ((214) 555-0147, 214-555-0147, +1 214 555 0147), plus the old Indian format
    var PHONE = /(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{4}|(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/, EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
    var mask = function (text) {
      var s = String(text || "");
      if (!s.trim()) return s;
      var low = s.toLowerCase();
      for (var i = 0; i < typed.length; i++) if (low.indexOf(typed[i]) >= 0) return s.replace(/\S/g, "•");
      if (PHONE.test(s) || EMAIL.test(s)) return s.replace(/\S/g, "•");
      return s;
    };

    var gzip = function (str) {
      if (!window.CompressionStream) return Promise.resolve(null);
      var cs = new Blob([str]).stream().pipeThrough(new CompressionStream("gzip"));
      return new Response(cs).arrayBuffer();
    };
    var qs = function (n, a, b, raw) {
      return "/api/replay?rid=" + rid + "&seq=" + (seq++) + "&sid=" + encodeURIComponent(sid) + "&page=" + encodeURIComponent(page)
        + "&vw=" + innerWidth + "&vh=" + innerHeight + "&n=" + n + "&t0=" + a + "&t1=" + b + (raw ? "&enc=raw" : "");
    };
    var halt = function () { stopped = true; buf = []; try { if (stopFn) stopFn(); } catch (e) {} };
    var flush = function (leaving) {
      if (!buf.length || stopped) return;
      var ev = buf; buf = [];
      var a = ev[0].timestamp || 0, b = ev[ev.length - 1].timestamp || 0;
      var json = JSON.stringify(ev);
      if (leaving) {
        // no time to compress on the way out: send it plain, the server gzips it
        var u = qs(ev.length, a, b, true);
        try {
          if (json.length < 60000 && navigator.sendBeacon) navigator.sendBeacon(u, new Blob([json], { type: "application/octet-stream" }));
          else fetch(u, { method: "POST", body: json, keepalive: json.length < 60000 }).catch(function () {});
        } catch (e) {}
        return;
      }
      gzip(json).then(function (gz) {
        var raw = !gz, body = gz || json;
        return fetch(qs(ev.length, a, b, raw), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: body });
      }).then(function (r) { return r && r.json(); }).then(function (j) { if (j && j.stop) halt(); }).catch(function () {});
    };

    var start = function () {
      var rr = window.rrwebRecord;
      if (!rr || !rr.record || stopped) return;
      scan();
      document.addEventListener("input", scan, true);
      document.addEventListener("change", scan, true);
      stopFn = rr.record({
        emit: function (e) { if (!stopped) buf.push(e); },
        maskAllInputs: true,
        maskTextSelector: "*",          // every text node goes through mask(), which leaves ordinary copy alone
        maskTextFn: mask,
        blockSelector: "iframe, [data-nh-norecord]",
        slimDOMOptions: "all",
        recordCanvas: false,
        collectFonts: false,
        inlineImages: false,
        sampling: { mousemove: 100, scroll: 150, media: 800, input: "last" }
      });
      // the page snapshot is the big first chunk; send it now, compressed, rather than hoping the
      // visitor stays 8 seconds — too big for the no-compression send on the way out
      setTimeout(function () { flush(false); }, 1500);
      setInterval(function () {
        if (Date.now() - t0 > MAX_MS) { flush(false); halt(); return; }
        flush(false);
      }, 8000);
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(true); });
      addEventListener("pagehide", function () { flush(true); });
    };
    var load = function () {
      var s = document.createElement("script");
      s.src = "/js/vendor/rrweb-record-2.1.6.min.js";
      s.async = true;
      s.onload = start;
      document.head.appendChild(s);
    };
    var idle = function () { (window.requestIdleCallback || function (f) { setTimeout(f, 1200); })(load, { timeout: 4000 }); };
    if (document.readyState === "complete") idle(); else addEventListener("load", idle);
  } catch (e) { /* a recorder must never break a page */ }
})();
