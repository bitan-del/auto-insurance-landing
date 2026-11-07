/* ==========================================================================
   PER-SITE TRACKER SCRIPT GENERATOR

   One <script> tag, any domain. Given a row from `tracked_sites`, this builds the
   JavaScript that site serves to its visitors, so an outside domain reports into the
   SAME analytics tables the landing pages use (visits + touchpoints) and fires its OWN
   marketing tags.

   Two rules shape everything here:

   1. STANDALONE PER SITE. Each site carries its own Meta pixel, GA4 id, Google Ads
      conversion id and custom snippet. Nothing is shared with the landing pages — a
      second brand on a second domain never reports into the first one's pixel.
   2. NEVER BREAK THE HOST PAGE. Every hook is wrapped. A blocked pixel, a missing
      selector, a CSP that refuses fbevents — none of it may throw into the page. We are
      a guest on someone else's site.

   The generated script matches the event depth of src/js/app.js on our own pages:
   pageview / heartbeat / exit / funnel step / max-scroll / per-section attention /
   device fingerprint (screen + UA Client Hints) / UTM + click ids, plus the ad-click
   cart stamp that src/js/site-track.js does for Shopify.

   SECRETS: the CAPI token is deliberately NOT part of the client config — server-side
   conversions are sent by the server (see /api/track), which looks the token up itself.
   Anything passed to trackerConfig() is public by definition: it ships to the browser.
   ========================================================================== */

/* Split a comma/newline separated selector or pattern list into clean parts. */
const parts = (v) => String(v || "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);

/* Section definitions come in as "selector|Label" per line — the label is what shows up in
   the admin's attention report. A bare selector uses itself as the label. */
function sectionList(v) {
  return parts(v).map((row) => {
    const i = row.indexOf("|");
    if (i === -1) return [row, row];
    return [row.slice(0, i).trim(), row.slice(i + 1).trim() || row.slice(0, i).trim()];
  }).filter(([sel]) => sel);
}

/* The public half of a site row — this is what the browser receives. Keep it small: it is
   inlined into every page load on that domain. */
export function trackerConfig(site, endpoint) {
  const s = site || {};
  return {
    key: s.key || "",
    endpoint: endpoint || "",
    pixel: String(s.meta_pixel || "").trim(),
    ga4: String(s.ga4_id || "").trim(),
    gads: String(s.gads_id || "").trim(),
    gadsLabel: String(s.gads_label || "").trim(),
    currency: String(s.currency || "INR").trim().toUpperCase(),
    stampCart: s.stamp_cart ? 1 : 0,
    sections: sectionList(s.sections),
    atc: parts(s.sel_atc),
    checkout: parts(s.sel_checkout),
    lead: parts(s.sel_lead),
    purchase: parts(s.purchase_url),
    valueSel: String(s.purchase_value_sel || "").trim(),
    refSel: String(s.purchase_ref_sel || "").trim(),
    custom: String(s.custom_head || ""),
  };
}

/* Serialize for inlining in a <script> / JS file. Escaping "<" keeps a "</script>" inside a
   custom snippet from terminating the tag when this lands in an HTML context; U+2028/U+2029
   are valid JSON but illegal raw in a JS string literal, so they are escaped, not dropped. */
const inline = (o) => JSON.stringify(o)
  .replace(/</g, "\\u003c")
  .replace(/\u2028/g, "\\u2028")
  .replace(/\u2029/g, "\\u2029");

export function trackerScript(site, endpoint) {
  const cfg = trackerConfig(site, endpoint);
  return `/* Nutriherbs tracker — site "${String(cfg.key).replace(/[^a-z0-9_.-]/gi, "")}".
   Generated per site from the admin's Connected sites card; do not edit by hand.
   Reports into ${endpoint}/api/track and fires this site's own marketing tags. */
(function () {
  "use strict";
  var C = ${inline(cfg)};
  if (!C.key) return;
  var ENDPOINT = C.endpoint + "/api/track";
  var SID_KEY = "nh_sid_" + C.key;
  var ATTR_KEY = "nh_attr_" + C.key;
  var FIRED_KEY = "nh_conv_" + C.key;

  /* ---- storage helpers: private mode / blocked cookies must not break anything ---- */
  function ls(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      localStorage.setItem(k, v); return v;
    } catch (e) { return null; }
  }
  function newId() { return "nhx_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  var sid = ls(SID_KEY) || ls(SID_KEY, newId()) || newId();

  /* ---- the visit's acquisition signals ---- */
  var q = {};
  try { q = new URLSearchParams(location.search); } catch (e) {}
  var get = function (k) { try { return q.get(k) || ""; } catch (e) { return ""; } };
  var utm = {
    utm_source: get("utm_source"), utm_medium: get("utm_medium"), utm_campaign: get("utm_campaign"),
    utm_term: get("utm_term"), utm_content: get("utm_content"),
    fbclid: get("fbclid"), gclid: get("gclid"), msclkid: get("msclkid")
  };

  /* ---- device fingerprint signals (same pair our own pages send) ---- */
  var screenInfo = null;
  try { screenInfo = { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 }; } catch (e) {}
  var uaData = null;
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(["model", "platform", "platformVersion", "fullVersionList"])
        .then(function (h) { uaData = h; send("device"); })["catch"](function () {});
    }
  } catch (e) {}

  /* ---- how far down the page they got ---- */
  var maxScroll = 0;
  function onScroll() {
    try {
      var h = document.documentElement;
      var denom = (h.scrollHeight - h.clientHeight) || 1;
      var pct = Math.round(((window.scrollY || h.scrollTop || 0) / denom) * 100);
      if (pct > maxScroll) maxScroll = Math.min(100, Math.max(0, pct));
    } catch (e) {}
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  /* ---- per-section attention: +1s/sec to whatever is centred in the viewport.
     With configured selectors this reads like the landing pages' report ("Hero",
     "Reviews"). Without any, we fall back to depth bands so an unconfigured site still
     answers "where did they linger" instead of reporting nothing. ---- */
  var dwell = {}, lastSection = "", clicks = 0;
  function activeSection() {
    try {
      if (C.sections.length) {
        var mid = window.innerHeight / 2;
        for (var i = 0; i < C.sections.length; i++) {
          var el = document.querySelector(C.sections[i][0]);
          if (!el) continue;
          var r = el.getBoundingClientRect();
          if (r.top <= mid && r.bottom >= mid) return C.sections[i][1];
        }
        return lastSection;
      }
      var band = Math.min(4, Math.floor(maxScroll / 20));
      return ["Top 0\\u201320%", "20\\u201340%", "40\\u201360%", "60\\u201380%", "80\\u2013100%"][band];
    } catch (e) { return lastSection; }
  }
  setInterval(function () {
    if (document.visibilityState !== "visible") return;
    var s = activeSection();
    if (s) { dwell[s] = (dwell[s] || 0) + 1; lastSection = s; }
  }, 1000);

  /* ---- read a cookie (for _fbp/_fbc: our server cannot see this domain's cookies, so the
     browser has to hand them over for CAPI match quality) ---- */
  function cookie(name) {
    try {
      var m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&") + "=([^;]*)"));
      return m ? decodeURIComponent(m[1]) : "";
    } catch (e) { return ""; }
  }

  /* ---- the beacon ---- */
  var step = 0;
  function send(event, extra, beacon) {
    var body;
    try {
      var d = {
        sessionId: sid, event: event, site: C.key,
        page: location.pathname + location.search, referrer: document.referrer || "",
        ua: navigator.userAgent, screen: screenInfo, uaData: uaData,
        step: step, scroll: maxScroll, sections: dwell, last_section: lastSection, wa_clicks: clicks,
        utm_source: utm.utm_source, utm_medium: utm.utm_medium, utm_campaign: utm.utm_campaign,
        utm_term: utm.utm_term, utm_content: utm.utm_content,
        fbclid: utm.fbclid, gclid: utm.gclid, msclkid: utm.msclkid,
        fbp: cookie("_fbp"), fbc: cookie("_fbc")
      };
      if (extra) for (var k in extra) d[k] = extra[k];
      body = JSON.stringify(d);
    } catch (e) { return; }
    try {
      if (beacon && navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
      } else {
        fetch(ENDPOINT, { method: "POST", mode: "cors", headers: { "Content-Type": "application/json" }, body: body, keepalive: true })["catch"](function () {});
      }
    } catch (e) { /* never break the host page */ }
  }

  /* ======================= MARKETING TAGS =======================
     Each is optional and independent. The Meta path is the delicate one: if the site
     ALREADY runs its own pixel, fbq exists before we touch it, and a plain fbq("track")
     would fire into every pixel on the page including theirs. So in that case we address
     ours by id with trackSingle and leave theirs alone. ------------------------------- */
  var fbOwn = false;   // true = we installed fbq, so plain track() is ours alone
  function initMeta() {
    if (!C.pixel) return;
    try {
      if (typeof window.fbq !== "function") {
        var n = window.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
        if (!window._fbq) window._fbq = n;
        n.push = n; n.loaded = true; n.version = "2.0"; n.queue = [];
        var s = document.createElement("script"); s.async = true;
        s.src = "https://connect.facebook.net/en_US/fbevents.js";
        var f = document.getElementsByTagName("script")[0];
        if (f && f.parentNode) f.parentNode.insertBefore(s, f); else document.head.appendChild(s);
        fbOwn = true;
      }
      window.fbq("init", C.pixel);
    } catch (e) {}
  }
  function metaTrack(event, params, custom) {
    if (!C.pixel || typeof window.fbq !== "function") return;
    try {
      if (fbOwn) window.fbq(custom ? "trackCustom" : "track", event, params || {});
      else window.fbq(custom ? "trackSingleCustom" : "trackSingle", C.pixel, event, params || {});
    } catch (e) {}
  }
  /* Advanced Matching — fbq hashes these in-browser before they leave the device. */
  function metaMatch(m) {
    if (!C.pixel || typeof window.fbq !== "function") return;
    var clean = {};
    for (var k in m) { var v = m[k]; if (v != null && String(v).trim() !== "") clean[k] = String(v).trim().toLowerCase(); }
    try { if (Object.keys(clean).length) window.fbq("init", C.pixel, clean); } catch (e) {}
  }

  /* gtag.js is one runtime shared by GA4 and Google Ads — load it once, config each id. */
  var gtagReady = false;
  function initGtag() {
    var ids = [];
    if (C.ga4) ids.push(C.ga4);
    if (C.gads) ids.push(C.gads);
    if (!ids.length) return;
    try {
      window.dataLayer = window.dataLayer || [];
      if (typeof window.gtag !== "function") {
        window.gtag = function () { window.dataLayer.push(arguments); };
        window.gtag("js", new Date());
      }
      if (!document.querySelector('script[src*="googletagmanager.com/gtag/js"]')) {
        var s = document.createElement("script"); s.async = true;
        s.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(ids[0]);
        document.head.appendChild(s);
      }
      for (var i = 0; i < ids.length; i++) window.gtag("config", ids[i]);
      gtagReady = true;
    } catch (e) {}
  }
  function ga4Event(name, params) {
    if (!C.ga4 || !gtagReady) return;
    try { window.gtag("event", name, params || {}); } catch (e) {}
  }
  function adsConversion(value, ref) {
    if (!C.gads || !gtagReady) return;
    try {
      var p = { value: value || 0, currency: C.currency };
      if (ref) p.transaction_id = String(ref);
      // send_to needs the label when one is configured; without it the account-level id still records
      p.send_to = C.gadsLabel ? (C.gads + "/" + C.gadsLabel) : C.gads;
      window.gtag("event", "conversion", p);
    } catch (e) {}
  }

  /* Custom snippet. innerHTML never executes <script>, so rebuild each script node —
     that is the only way a pasted vendor tag actually runs. */
  function initCustom() {
    if (!C.custom) return;
    try {
      var t = document.createElement("template");
      t.innerHTML = C.custom;
      var nodes = Array.prototype.slice.call(t.content.childNodes);
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (node.tagName === "SCRIPT") {
          var s = document.createElement("script");
          for (var a = 0; a < node.attributes.length; a++) s.setAttribute(node.attributes[a].name, node.attributes[a].value);
          s.text = node.text || "";
          document.head.appendChild(s);
        } else {
          document.head.appendChild(node);
        }
      }
    } catch (e) {}
  }

  initMeta();
  initGtag();
  initCustom();

  /* ======================= FUNNEL EVENTS =======================
     Selectors are per site because no two storefronts mark up a buy button the same way.
     Delegated + capturing, so a button rendered later (or inside a drawer) still counts. */
  function matches(el, sels) {
    if (!el || !el.closest || !sels.length) return false;
    for (var i = 0; i < sels.length; i++) { try { if (el.closest(sels[i])) return true; } catch (e) {} }
    return false;
  }
  function money(txt) {
    var n = String(txt || "").replace(/[^0-9.]/g, "");
    var v = parseFloat(n);
    return isFinite(v) ? v : 0;
  }
  function readValue() {
    // 1) an explicit selector the admin configured wins
    if (C.valueSel) { try { var el = document.querySelector(C.valueSel); if (el) { var v = money(el.textContent); if (v) return v; } } catch (e) {} }
    // 2) Shopify hands the order total to the order-status page
    try { if (window.Shopify && window.Shopify.checkout && window.Shopify.checkout.total_price) { var sv = money(window.Shopify.checkout.total_price); if (sv) return sv; } } catch (e) {}
    // 3) schema.org Order/Invoice JSON-LD, which most carts emit on the receipt
    try {
      var tags = document.querySelectorAll('script[type="application/ld+json"]');
      for (var i = 0; i < tags.length; i++) {
        var j = JSON.parse(tags[i].textContent || "{}");
        var arr = Array.isArray(j) ? j : [j];
        for (var k = 0; k < arr.length; k++) {
          var o = arr[k] || {};
          var t = o.total || o.price || (o.priceSpecification && o.priceSpecification.price) ||
                  (o.partOfInvoice && o.partOfInvoice.totalPaymentDue && o.partOfInvoice.totalPaymentDue.price);
          if (t) { var jv = money(t); if (jv) return jv; }
        }
      }
    } catch (e) {}
    return 0;
  }
  function readRef() {
    if (C.refSel) { try { var el = document.querySelector(C.refSel); if (el) return String(el.textContent || "").trim().slice(0, 60); } catch (e) {} }
    try { if (window.Shopify && window.Shopify.checkout && window.Shopify.checkout.order_id) return String(window.Shopify.checkout.order_id); } catch (e) {}
    try { var m = location.pathname.match(/\\/(?:orders|thank_you|order-confirmed)\\/?([A-Za-z0-9_-]{3,})?/); if (m && m[1]) return m[1]; } catch (e) {}
    return "";
  }
  function onPurchasePage() {
    if (!C.purchase.length) return false;
    var here = (location.pathname + location.search).toLowerCase();
    for (var i = 0; i < C.purchase.length; i++) { if (here.indexOf(C.purchase[i].toLowerCase()) !== -1) return true; }
    return false;
  }

  document.addEventListener("click", function (e) {
    var el = e.target;
    try {
      if (matches(el, C.atc)) {
        step = Math.max(step, 1);
        send("atc"); metaTrack("AddToCart", { currency: C.currency }); ga4Event("add_to_cart", { currency: C.currency });
      } else if (matches(el, C.checkout)) {
        step = Math.max(step, 2);
        send("checkout"); metaTrack("InitiateCheckout", { currency: C.currency }); ga4Event("begin_checkout", { currency: C.currency });
      } else if (matches(el, C.lead)) {
        step = Math.max(step, 2);
        send("lead"); metaTrack("Lead"); ga4Event("generate_lead", {});
      }
      // bailing out to WhatsApp is the same signal here as on the landing pages
      var wa = el && el.closest && el.closest('a[href*="wa.me"], a[href*="api.whatsapp"]');
      if (wa) { clicks++; send("wa", null, true); }
    } catch (err) { /* never break the host page */ }
  }, true);

  /* Purchase. Fires once per order: a refresh of the receipt page, or a second tab on it,
     must not double-count. Keyed on the order ref when the page exposes one, else on the
     receipt URL itself. The event_id travels with the beacon so the server-side CAPI copy
     and this browser event are de-duplicated by Meta into ONE conversion. */
  function firePurchase() {
    if (!onPurchasePage()) return;
    var ref = readRef();
    var mark = "p:" + (ref || location.pathname);
    var seen = [];
    try { seen = JSON.parse(ls(FIRED_KEY) || "[]"); } catch (e) { seen = []; }
    if (seen.indexOf(mark) !== -1) return;
    seen.push(mark); if (seen.length > 40) seen = seen.slice(-40);
    ls(FIRED_KEY, JSON.stringify(seen));

    var value = readValue();
    var eventId = "nhp_" + (ref || sid) + "_" + Math.floor(Date.now() / 1000);
    step = Math.max(step, 4);
    send("purchase", { value: value, order_ref: ref, event_id: eventId, currency: C.currency });
    metaTrack("Purchase", { value: value, currency: C.currency, eventID: eventId });
    ga4Event("purchase", { value: value, currency: C.currency, transaction_id: ref || undefined });
    adsConversion(value, ref);
  }

  /* ---- STAMP THE AD CLICK ONTO THE SHOPIFY CART ----------------------------------------
     Our sid lives in localStorage, so this remembers an ad click indefinitely, while
     Shopify's own landing_site is per checkout session — a buyer who clicks an ad, leaves,
     and returns days later reads as "direct" to Shopify. Copying the touch onto the CART
     makes it ride through checkout into the order's note_attributes, which the analytics
     backend already reads. Keys are nh_-prefixed: a bare "source" attribute is what marks
     an order as one of OUR pushed landing orders, and reusing it would misfile every
     storefront sale. */
  function lastAdTouch() {
    var incoming = utm.gclid || utm.msclkid || utm.fbclid || utm.utm_source;
    if (incoming) {
      var next = {
        source: utm.utm_source || (utm.gclid ? "google" : utm.msclkid ? "bing" : utm.fbclid ? "fb" : ""),
        gclid: utm.gclid, fbclid: utm.fbclid, msclkid: utm.msclkid, campaign: utm.utm_campaign
      };
      ls(ATTR_KEY, JSON.stringify(next));
      return next;
    }
    try { return JSON.parse(ls(ATTR_KEY) || "null"); } catch (e) { return null; }
  }
  function stampCart() {
    if (!C.stampCart) return;
    var a = lastAdTouch();
    if (!a) return;                                   // nothing to attribute, leave the cart alone
    try { if (sessionStorage.getItem("nh_stamped_" + C.key) === "1") return; } catch (e) {}
    var want = { nh_sid: sid, nh_source: a.source, nh_gclid: a.gclid, nh_fbclid: a.fbclid, nh_msclkid: a.msclkid, nh_campaign: a.campaign };
    var attributes = {};
    for (var k in want) if (want[k]) attributes[k] = String(want[k]);
    if (!attributes.nh_source && !attributes.nh_gclid && !attributes.nh_fbclid && !attributes.nh_msclkid) return;
    try {
      // same-origin on the storefront; on any page without the Cart AJAX API this fails quietly
      fetch("/cart/update.js", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attributes: attributes }), keepalive: true
      }).then(function (r) {
        if (r && r.ok) { try { sessionStorage.setItem("nh_stamped_" + C.key, "1"); } catch (e) {} }
      })["catch"](function () {});
    } catch (e) {}
  }

  /* ---- page load ---- */
  function pageview() {
    send("pageview");
    metaTrack("PageView");
    ga4Event("page_view", { page_location: location.href, page_path: location.pathname });
    // ViewContent on a product page, matching what our own pages fire on load
    if (/\\/products?\\//i.test(location.pathname)) metaTrack("ViewContent", { currency: C.currency });
    stampCart();
    firePurchase();
  }
  pageview();

  /* SPA/headless storefronts change route without a document load — re-fire on history
     navigation so those sites aren't reduced to a single pageview per session. */
  try {
    var lastPath = location.pathname + location.search;
    var onRoute = function () {
      var now = location.pathname + location.search;
      if (now === lastPath) return;
      lastPath = now; maxScroll = 0; onScroll();
      pageview();
    };
    ["pushState", "replaceState"].forEach(function (m) {
      var orig = history[m];
      if (typeof orig !== "function") return;
      history[m] = function () { var r = orig.apply(this, arguments); try { onRoute(); } catch (e) {} return r; };
    });
    window.addEventListener("popstate", onRoute);
  } catch (e) {}

  /* ---- liveness + exit ---- */
  setInterval(function () { if (document.visibilityState === "visible") send("heartbeat"); }, 25000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") send("heartbeat"); });
  window.addEventListener("pagehide", function () { send("exit", null, true); });

  /* ---- identity handed over by the host page, if it wants to -------------------------
     window.nhTrack("identify", {phone, email, name, city, state, zip}) feeds Advanced
     Matching + our visitor list; window.nhTrack("<event>", {...}) fires a custom event on
     every configured tag at once. Optional: a site that never calls this still works. */
  window.nhTrack = function (event, data) {
    try {
      data = data || {};
      if (event === "identify") {
        metaMatch({ ph: data.phone, em: data.email, fn: data.firstName || data.name, ln: data.lastName, ct: data.city, st: data.state, zp: data.zip });
        send("identify", { name: data.name || "", phone: data.phone || "" });
        return;
      }
      send(String(event).slice(0, 40), { value: Number(data.value) || 0 });
      metaTrack(String(event).slice(0, 40), { value: Number(data.value) || 0, currency: C.currency }, true);
      ga4Event(String(event).slice(0, 40).toLowerCase().replace(/[^a-z0-9_]/g, "_"), { value: Number(data.value) || 0 });
    } catch (e) {}
  };
})();
`;
}
