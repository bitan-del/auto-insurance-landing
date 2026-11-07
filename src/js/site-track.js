/* Nutriherbs cross-domain tracking snippet — SUPERSEDED, KEPT AS A FALLBACK.
   ---------------------------------------------------------------------------------------
   /js/site-track.js is now served DYNAMICALLY per connected site (see server.js's
   /js/track.js route + server/tracker.js), which is what lets any domain be added from
   Admin -> Settings -> Connected sites with its own pixel/GA4/Ads tags. This file is only
   reached if that generation throws, and it reproduces the original storefront-only
   behaviour: pageviews + the ad-click cart stamp, no marketing tags.
   Do not add features here — add them in server/tracker.js.
   ---------------------------------------------------------------------------------------
   The tag itself is unchanged and still correct to paste (Shopify: Online Store -> Themes
   -> Edit code -> layout/theme.liquid, just before </head>):

     <script src="https://first.try.nutriherbs.in/js/site-track.js" async></script>

   It reports pageviews from nutriherbs.in into the same analytics dashboard used by the
   landing pages (Admin -> Analytics), tagged site:"storefront" so the two can be told
   apart or merged. Session id lives in this domain's own localStorage — Shopify sessions
   never merge with a first.try.nutriherbs.in session (different origins can't share
   localStorage), but attribution/geo/device/source all resolve the same way either side. */
(function () {
  "use strict";
  var ENDPOINT = "https://first.try.nutriherbs.in/api/track";
  var SID_KEY = "nh_shop_sid";

  function getSessionId() {
    try {
      var id = localStorage.getItem(SID_KEY);
      if (!id) {
        id = "nhs_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        localStorage.setItem(SID_KEY, id);
      }
      return id;
    } catch (e) {
      // localStorage blocked (private mode / cookie settings) — fall back to a per-load id
      return "nhs_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }
  }

  var sid = getSessionId();
  var q = {};
  try { q = new URLSearchParams(location.search); } catch (e) {}
  var get = function (k) { try { return q.get(k) || ""; } catch (e) { return ""; } };
  var utm = {
    utm_source: get("utm_source"), utm_medium: get("utm_medium"), utm_campaign: get("utm_campaign"),
    utm_term: get("utm_term"), utm_content: get("utm_content"), fbclid: get("fbclid"),
    gclid: get("gclid"), msclkid: get("msclkid"),
  };

  var screenInfo = null;
  try { screenInfo = { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 }; } catch (e) {}
  var uaData = null;
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(["model", "platform", "platformVersion", "fullVersionList"])
        .then(function (h) { uaData = h; send("device"); }).catch(function () {});
    }
  } catch (e) {}

  function send(event, beacon) {
    var body;
    try {
      body = JSON.stringify({
        sessionId: sid, event, site: "storefront",
        page: location.pathname + location.search, referrer: document.referrer || "",
        ua: navigator.userAgent, screen: screenInfo, uaData: uaData,
        utm_source: utm.utm_source, utm_medium: utm.utm_medium, utm_campaign: utm.utm_campaign,
        utm_term: utm.utm_term, utm_content: utm.utm_content, fbclid: utm.fbclid,
        gclid: utm.gclid, msclkid: utm.msclkid,
      });
    } catch (e) { return; }
    try {
      if (beacon && navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
      } else {
        fetch(ENDPOINT, { method: "POST", mode: "cors", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(function () {});
      }
    } catch (e) { /* never break the storefront */ }
  }

  /* ---- STAMP THE AD CLICK ONTO THE SHOPIFY CART -------------------------------------
     Our sid lives in localStorage, so this tracker remembers an ad click indefinitely.
     Shopify's own landing_site is per CHECKOUT SESSION, so a buyer who clicks a Google ad,
     leaves, and comes back days later to buy is recorded by Shopify as "direct". That is why
     123 of 125 storefront orders reached the dashboard with no attribution at all while Google
     Ads reported 53 purchases in the same window.
     Fix: remember the last ad touch here, and copy it onto the CART. Cart attributes ride
     through checkout and land on the order as note_attributes, which the analytics backend
     already reads — so the order itself carries the click id even when Shopify has forgotten
     where the visit came from. Keys are nh_-prefixed: a bare "source" attribute is what marks
     an order as one of OUR pushed landing orders, and reusing it here would misfile every
     storefront sale. */
  var ATTR_KEY = "nh_shop_attr";
  function lastAdTouch() {
    var incoming = utm.gclid || utm.msclkid || utm.fbclid || utm.utm_source;
    if (incoming) {
      // a fresh ad click wins — it is the touch that produced THIS visit
      var next = {
        source: utm.utm_source || (utm.gclid ? "google" : utm.msclkid ? "bing" : utm.fbclid ? "fb" : ""),
        gclid: utm.gclid, fbclid: utm.fbclid, msclkid: utm.msclkid, campaign: utm.utm_campaign,
      };
      try { localStorage.setItem(ATTR_KEY, JSON.stringify(next)); } catch (e) {}
      return next;
    }
    try { return JSON.parse(localStorage.getItem(ATTR_KEY) || "null"); } catch (e) { return null; }
  }

  function stampCart() {
    var a = lastAdTouch();
    if (!a) return;                                   // nothing to attribute, leave the cart alone
    try { if (sessionStorage.getItem("nh_shop_stamped") === "1") return; } catch (e) {}
    var want = { nh_sid: sid, nh_source: a.source, nh_gclid: a.gclid, nh_fbclid: a.fbclid, nh_msclkid: a.msclkid, nh_campaign: a.campaign };
    var attributes = {};
    for (var k in want) if (want[k]) attributes[k] = String(want[k]);
    if (!attributes.nh_source && !attributes.nh_gclid && !attributes.nh_fbclid && !attributes.nh_msclkid) return;
    try {
      // same-origin on the storefront; on any page without the Cart AJAX API this just fails quietly
      fetch("/cart/update.js", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attributes: attributes }), keepalive: true,
      }).then(function (r) {
        if (r && r.ok) { try { sessionStorage.setItem("nh_shop_stamped", "1"); } catch (e) {} }
      }).catch(function () { /* never break the storefront */ });
    } catch (e) { /* never break the storefront */ }
  }

  send("pageview");
  stampCart();
  setInterval(function () { if (document.visibilityState === "visible") send("heartbeat"); }, 25000);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") send("heartbeat"); });
  window.addEventListener("pagehide", function () { send("exit", true); });
})();
