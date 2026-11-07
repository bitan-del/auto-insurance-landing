/* Standalone interactivity for the cloned ashwagold-10g page.
   Replaces the source's backend-coupled core.min.js for:
   - image slider (thumbnails + prev/next)
   - FAQ accordion (toggle .active; CSS handles the collapse)
   Pure vanilla, no backend calls. */
(function () {
  "use strict";

  // ---------- Meta Pixel: ViewContent for this product page ----------
  // The base pixel (PageView) is in the page <head>; fire a product ViewContent
  // so this landing page is tracked like a product page (retargeting/optimization).
  // The deeper funnel (AddToCart/Lead/InitiateCheckout/Purchase) fires inside the
  // order modal (/order) and the thank-you pages, same pixel id.
  (function fbViewContent() {
    if (typeof window.fbq !== "function") return;
    try {
      window.fbq("track", "ViewContent", {
        content_type: "product",
        content_ids: ["NH-AG-10G"],
        content_name: "Shilajit Resin AshwaGold (10g)",
        value: 349,
        currency: "INR",
      });
    } catch (e) {}
  })();

  // ---------- image slider ----------
  document.querySelectorAll(".image-slider").forEach(function (sl) {
    var main = sl.querySelector(".is-image-wrapper .img img") || sl.querySelector(".is-image-wrapper img");
    var thumbs = Array.prototype.slice.call(sl.querySelectorAll(".is-thumbnail"));
    if (!main || !thumbs.length) return;
    var idx = 0;
    function show(n) {
      idx = (n + thumbs.length) % thumbs.length;
      var t = thumbs[idx];
      var src = t.getAttribute("data-img") || (t.querySelector("img") && t.querySelector("img").src);
      if (src) { main.src = src; main.removeAttribute("srcset"); }
      thumbs.forEach(function (el, i) { el.classList.toggle("active", i === idx); });
    }
    thumbs.forEach(function (t, n) { t.addEventListener("click", function () { show(n); }); });
    var prev = sl.querySelector(".prev"), next = sl.querySelector(".next");
    if (prev) prev.addEventListener("click", function (e) { e.preventDefault(); show(idx - 1); });
    if (next) next.addEventListener("click", function (e) { e.preventDefault(); show(idx + 1); });
    show(0);
  });

  // ---------- FAQ accordion ----------
  document.querySelectorAll(".faq .faq-header").forEach(function (h) {
    h.addEventListener("click", function () {
      var faq = h.closest(".faq");
      if (faq) faq.classList.toggle("active");
    });
  });

  // ---------- order modal (Buy Now / sticky Order Now -> embedded order form) ----------
  // Opens the tested COD + Razorpay checkout flow (/order) in an isolated iframe,
  // instead of leaving the page for the old backend checkout.
  var overlay, frame, box;
  // the embed (/order) posts its content height; size the BOX to it (iframe fills 100%)
  // so there is no empty black space below the form; cap at 92vh and let the form
  // scroll inside the iframe when a step is taller than the screen.
  window.addEventListener("message", function (e) {
    if (box && e.data && typeof e.data.nhOrderH === "number" && e.data.nhOrderH > 80) {
      var cap = Math.round(window.innerHeight * 0.92);
      var hh = Math.min(e.data.nhOrderH, cap);
      box.style.setProperty("height", hh + "px", "important");
      // the scraped page has iframe CSS rules; force our modal iframe to match the box
      if (frame) frame.style.setProperty("height", hh + "px", "important");
    }
  });
  function buildModal() {
    if (overlay) return;
    var css = document.createElement("style");
    css.textContent =
      ".nh-order-overlay{position:fixed;inset:0;z-index:99999;display:none;background:rgba(0,0,0,.72);" +
      "backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);align-items:center;justify-content:center;padding:14px}" +
      ".nh-order-overlay.is-open{display:flex}" +
      ".nh-order-box{position:relative;width:100%;max-width:520px;height:80vh;max-height:92vh;background:#100e0a;" +
      "border-radius:18px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.6)}" +
      ".nh-order-box iframe{width:100%;height:100%;border:0;display:block;background:#100e0a}" +
      ".nh-order-close{position:absolute;top:10px;right:10px;z-index:2;width:38px;height:38px;border-radius:50%;" +
      "border:none;cursor:pointer;background:rgba(20,18,12,.85);color:#f4efe3;font-size:22px;line-height:38px;text-align:center}" +
      ".nh-order-close:hover{background:#241f15}";
    document.head.appendChild(css);
    overlay = document.createElement("div");
    overlay.className = "nh-order-overlay";
    overlay.innerHTML =
      '<div class="nh-order-box">' +
      '<button class="nh-order-close" aria-label="Close">&times;</button>' +
      '<iframe title="Complete your order" loading="lazy"></iframe>' +
      "</div>";
    document.body.appendChild(overlay);
    frame = overlay.querySelector("iframe");
    box = overlay.querySelector(".nh-order-box");
    overlay.querySelector(".nh-order-close").addEventListener("click", closeModal);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) closeModal(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeModal(); });
  }
  function openModal() {
    buildModal();
    if (!frame.src) {
      // Hand the embedded checkout this page's session id + path so the order's
      // analytics roll up to THIS landing page as a single session (exact conversion,
      // no double-count). psid = the same key the page tracker below uses.
      var psid = ""; try { psid = localStorage.getItem("nh_sid_ashwagold") || ""; } catch (e) {}
      var src = "/order?embed=1&ppage=" + encodeURIComponent(location.pathname);
      if (psid) src += "&psid=" + encodeURIComponent(psid);
      frame.src = src;
    }
    overlay.classList.add("is-open");
    document.body.style.overflow = "hidden";
  }
  function closeModal() {
    if (!overlay) return;
    overlay.classList.remove("is-open");
    document.body.style.overflow = "";
  }
  document.querySelectorAll(".buy_now_btn, .sticky_now_btn").forEach(function (btn) {
    btn.addEventListener("click", function (e) { e.preventDefault(); openModal(); });
  });
})();

/* ---------- page-level visit tracking (feeds the /admin Analytics dashboard) ----------
   This static landing page does not load the main app.js, so it had no analytics at all.
   Lightweight pageview / heartbeat / scroll / WhatsApp tracking, posted to /api/track with
   the page path so it shows up under the "AshwaGold 10g" page in the admin dropdown. Uses
   its OWN session-id key so these visits stay separate rows from the main-page sessions
   (clean per-page numbers). Device/IP/tier are derived server-side. Never blocks the page. */
(function () {
  "use strict";
  try {
    var KEY = "nh_sid_ashwagold";
    var sid = localStorage.getItem(KEY);
    if (!sid) { sid = "ag-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); try { localStorage.setItem(KEY, sid); } catch (e) {} }
    var q = new URLSearchParams(location.search);
    var maxScroll = 0, waClicks = 0, uaData = null;
    function onScroll() {
      var h = document.documentElement;
      var d = (h.scrollHeight - h.clientHeight) || 1;
      var pct = Math.round(((window.scrollY || h.scrollTop || 0) / d) * 100);
      if (pct > maxScroll) maxScroll = Math.min(100, pct);
    }
    window.addEventListener("scroll", onScroll, { passive: true }); onScroll();
    function send(event, beacon) {
      var body = JSON.stringify({
        sessionId: sid, event: event, scroll: maxScroll, wa_clicks: waClicks,
        page: location.href, referrer: document.referrer || "",
        ua: navigator.userAgent, screen: { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 }, uaData: uaData,
        utm_source: q.get("utm_source") || "", utm_medium: q.get("utm_medium") || "", utm_campaign: q.get("utm_campaign") || "", fbclid: q.get("fbclid") || ""
      });
      try {
        if (beacon && navigator.sendBeacon) navigator.sendBeacon("/api/track", new Blob([body], { type: "application/json" }));
        else fetch("/api/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true }).catch(function () {});
      } catch (e) {}
    }
    document.addEventListener("click", function (e) {
      var a = e.target && e.target.closest && e.target.closest('a[href*="wa.me"], a[href*="api.whatsapp"]');
      if (a) { waClicks++; send("wa", true); }
    }, true);
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        navigator.userAgentData.getHighEntropyValues(["model", "platform", "platformVersion", "fullVersionList"])
          .then(function (h) { uaData = h; send("device"); }).catch(function () {});
      }
    } catch (e) {}
    send("pageview");
    setInterval(function () { if (document.visibilityState === "visible") send("heartbeat"); }, 25000);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") send("heartbeat"); });
    window.addEventListener("pagehide", function () { send("exit", true); });
  } catch (e) { /* never break the page */ }
})();
