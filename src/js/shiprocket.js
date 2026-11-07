/* ==========================================================================================
   Shiprocket Checkout — CUSTOM (headless) launcher. Loaded ONLY on /shiprocket (a clone of the
   white ad page). On a buy CTA: fetch a checkout token from our backend (which signs + calls
   Shiprocket, keeping the API secret server-side), then open the Shiprocket auto-fill checkout via
   HeadlessCheckout.addToCart. Shiprocket handles address auto-fill + payment (COD/prepaid) and
   posts the order back to our /api/shiprocket/order-webhook. No Shopify.
   The checkout-ui shopify.js (which defines HeadlessCheckout) is injected server-side.
   ========================================================================================== */
(function () {
  var CFG = window.NH_SR || {};
  function selectedPack() {
    var r = document.querySelector('input[name="pack"]:checked');
    return r ? String(r.value).replace(/\D/g, "") : "10";
  }
  function utmParams() { return (location.search || "").replace(/^\?/, ""); }

  /* ---- Meta Pixel: OWNERSHIP SPLIT (decided by the owner, 2026-07-30) ----
     This page fires PageView + ViewContent + AddToCart. Everything from InitiateCheckout
     onward (AddPaymentInfo, Purchase) belongs to Fastrr, configured in its Tracking Info tab.
     Do NOT add InitiateCheckout here: Fastrr already sends it, on the same pixel id, and a
     second copy from us is counted separately rather than merged.

     AddToCart fires on the Buy Now press — NOT on picking a pack. Selecting a radio is not an
     add-to-cart, and firing there inflated the event for anyone browsing the packs.

     app.js owns the pack table and the fbq wrappers (window.NH_FB), so there is no second copy
     of the SKUs to drift. NH_FB is not defined at parse time — both files are defer and this
     one is injected into <head>, so it runs first — but every call below happens inside an
     event handler, long after app.js has run. */
  var fbAtcSent = {};
  function fbAddToCart() {
    var api = window.NH_FB;
    if (!api || typeof api.track !== "function") return;
    var p = api.pack();
    if (!p) return;
    if (fbAtcSent[p.value]) return;   // one per pack: re-opening the same checkout is not a new add
    fbAtcSent[p.value] = true;
    api.track("AddToCart", api.contents(p));
  }

  // Lazy-load the Fastrr checkout SDK (shopify.css + shopify.js) on the FIRST buy click instead of
  // in <head> on every page view — the SDK eagerly boots an external checkout iframe, which made
  // the page sluggish. Idempotent; resolves when window.HeadlessCheckout is available (or on error).
  var _fastrr = null;
  function ensureFastrr() {
    if (window.HeadlessCheckout) return Promise.resolve();
    if (_fastrr) return _fastrr;
    var ui = String(CFG.ui || "https://checkout-ui.shiprocket.com").replace(/\/$/, "");
    _fastrr = new Promise(function (resolve) {
      try {
        if (!document.getElementById("nh-sr-css")) {
          var l = document.createElement("link"); l.id = "nh-sr-css"; l.rel = "stylesheet"; l.href = ui + "/assets/styles/shopify.css";
          document.head.appendChild(l);
        }
        var s = document.createElement("script"); s.src = ui + "/assets/js/channels/shopify.js"; s.defer = true;
        s.onload = function () { resolve(); }; s.onerror = function () { resolve(); };
        document.head.appendChild(s);
      } catch (e) { resolve(); }
    });
    return _fastrr;
  }

  // ---- Checkout-token prefetch ----------------------------------------------------------------
  // Minting a token (our backend -> Shiprocket's access-token API) can take several SECONDS cold,
  // and it used to run synchronously on the Buy Now click — that was the "huge" wait before the
  // form opened. Instead we prefetch it the moment the shopper shows intent (reaches the pack
  // picker / changes a pack), cache it per pack, and hand it over instantly on click.
  var _tok = {};             // pack -> { d, at }  (d = {ok,token,orderId,fallbackUrl})
  var _tokInflight = {};     // pack -> Promise (dedupe concurrent prefetches)
  var TOK_TTL = 4 * 60 * 1000;
  function fetchToken(pack) {
    if (_tokInflight[pack]) return _tokInflight[pack];
    var pr = fetch("/api/shiprocket/checkout-token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pack: pack, utm: utmParams() }),
    }).then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.ok && d.token) _tok[pack] = { d: d, at: Date.now() }; return d; })
      .catch(function () { return null; })
      .then(function (d) { delete _tokInflight[pack]; return d; });
    _tokInflight[pack] = pr;
    return pr;
  }
  function prefetchToken(pack) {
    var c = _tok[pack];
    if (c && (Date.now() - c.at) < TOK_TTL) return; // already have a fresh one
    fetchToken(pack);                               // fire-and-forget, cached on arrival
  }
  // Fast path: return a cached-fresh token immediately; otherwise await a fresh fetch.
  async function getToken(pack) {
    var c = _tok[pack];
    if (c && (Date.now() - c.at) < TOK_TTL) return c.d;
    return await fetchToken(pack);
  }

  var busy = false, lastPack = null;
  // Instant loading overlay so a pack-switch (which rebuilds the Fastrr checkout) never looks stuck.
  function showSrLoader() {
    if (!document.getElementById("nh-sr-loader-css")) {
      var css = document.createElement("style"); css.id = "nh-sr-loader-css";
      css.textContent = "#nh-sr-loader{position:fixed;inset:0;z-index:2147483646;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:rgba(20,18,12,.55);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px)}#nh-sr-loader .sp{width:46px;height:46px;border:4px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:nhspin .8s linear infinite}#nh-sr-loader p{color:#fff;font:600 .85rem/1.4 -apple-system,BlinkMacSystemFont,sans-serif;margin:0}@keyframes nhspin{to{transform:rotate(360deg)}}";
      document.head.appendChild(css);
    }
    var d = document.getElementById("nh-sr-loader");
    if (!d) { d = document.createElement("div"); d.id = "nh-sr-loader"; d.innerHTML = '<div class="sp"></div><p>Opening secure checkout…</p>'; document.body.appendChild(d); }
    d.style.display = "flex";
    // hide once the Shiprocket checkout has actually rendered (its iframe is present), or after a safety timeout
    var tries = 0, t = setInterval(function () {
      tries++;
      var c = document.getElementById("fastrr-main-container");
      if ((c && c.style.display !== "none" && c.querySelector("iframe")) || tries > 66) { clearInterval(t); hideSrLoader(); }
    }, 150);
  }
  function hideSrLoader() { var d = document.getElementById("nh-sr-loader"); if (d) d.style.display = "none"; }
  async function startCheckout(ev) {
    if (busy) return; busy = true;
    try {
      ensureFastrr(); // kick off the SDK load in parallel (first click only)
      var pack = selectedPack();
      // Use the token prefetched on pack-select if it's ready; else fetch now (cold path).
      var d = await getToken(pack);
      delete _tok[pack]; // a token backs one checkout open — drop it so the next fresh open re-mints
      if (!d || !d.ok || !d.token) { busy = false; hideSrLoader(); alert(d && d.error ? ("Checkout unavailable: " + d.error) : "Checkout is not set up yet."); return; }
      if (!(window.HeadlessCheckout && typeof window.HeadlessCheckout.addToCart === "function")) {
        // checkout-ui script not ready — retry briefly
        var tries = 0, t = setInterval(function () {
          tries++;
          if (window.HeadlessCheckout && window.HeadlessCheckout.addToCart) { clearInterval(t); busy = false; fire(ev, d); }
          else if (tries > 40) { clearInterval(t); busy = false; hideSrLoader(); alert("Checkout is still loading, please try again."); }
        }, 150);
        return;
      }
      busy = false; fire(ev, d);
    } catch (e) { busy = false; hideSrLoader(); alert("Could not start checkout. Please try again."); }
  }
  // Fastrr keeps the FIRST cart it built and re-opens it on the next Buy click (it only HIDES the
  // modal on close, never destroys the cart) — so a shopper who changes packs would see the old
  // pack's price. Clear Fastrr's cart state + container before each open so the freshly-tokenised
  // checkout for the CURRENTLY selected pack always renders.
  function resetFastrrCart() {
    try {
      [localStorage, sessionStorage].forEach(function (s) {
        var rm = [];
        for (var i = 0; i < s.length; i++) { var k = s.key(i); if (/cart|fastrr|pickrr|checkout|resume|shiprocket|boost/i.test(k)) rm.push(k); }
        rm.forEach(function (k) { try { s.removeItem(k); } catch (e) {} });
      });
    } catch (e) {}
    var c = document.getElementById("fastrr-main-container"); if (c && c.parentNode) c.parentNode.removeChild(c);
  }
  function fire(ev, d) {
    try {
      resetFastrrCart();
      window.HeadlessCheckout.addToCart(ev, d.token, { fallbackUrl: d.fallbackUrl || (location.origin + "/order"), isInitiatedFromApp: true });
      // Only after the modal is actually up, so a checkout that failed to open is never reported
      // as an add-to-cart. This is the ONLY place AddToCart fires — the Buy Now press.
      fbAddToCart();
      lastPack = selectedPack(); // remember what we just opened, so re-clicking the SAME pack reuses it instantly
    } catch (e) { hideSrLoader(); alert("Could not open checkout. Please try again."); }
  }

  function isBuyCta(el) {
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      if (n.matches && n.matches('a[href="#order"], .btn--gold, .sticky-buy, .sticky-buy__btn, .nav__cta, .nav__cta-link, [data-buy], [data-scroll]')) return n;
      var t = (n.textContent || "").trim().toLowerCase();
      if (n.tagName && /^(a|button|span|div)$/i.test(n.tagName) && t.length < 40 && /(order now|buy now|place order|order karein|abhi order)/.test(t)) return n;
    }
    return null;
  }

  // capture-phase so we win over the page's own (app.js) scroll/modal handlers
  document.addEventListener("click", function (e) {
    var cta = isBuyCta(e.target);
    if (!cta) return;
    e.preventDefault(); e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    // Only the pack step's own Buy Now (inside the #order form, after a pack is chosen) opens the
    // Shiprocket checkout. Hero / nav / sticky "Buy Now" just scroll down to the pack picker first —
    // so the shopper always selects a pack (and its price) before checkout opens.
    if (!(cta.closest && cta.closest("#order"))) {
      // Tapping a hero/nav/sticky Buy is the earliest, strongest intent signal — start minting the
      // token AND warming the SDK NOW (while we scroll) so both are ready by the time they hit the
      // pack's Buy Now.
      try { ensureFastrr(); prefetchToken(selectedPack()); } catch (e) {}
      var picker = document.getElementById("order") || document.querySelector('.order__card, fieldset[data-step="1"]');
      if (picker && picker.scrollIntoView) picker.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    var cur = selectedPack();
    var prev = document.getElementById("fastrr-main-container");
    // SAME pack already built -> re-show it instantly (no token fetch, no rebuild, no delay)
    if (prev && cur === lastPack) {
      prev.style.display = "";
      return;
    }
    // pack changed (or first open) -> show a loader while the fresh checkout builds
    showSrLoader();
    startCheckout(e);
  }, true);

  /* ---- Shiprocket checkout: shrink the oversized modal + add a close (X) button ----
     Shiprocket injects #fastrr-main-container (dim backdrop) holding .headless-modal +
     #headless-iframe (its checkout, cross-origin). By default the modal spans the full width and
     has no close control. We constrain it to a centered panel and add our own X. */
  (function injectStyle() {
    if (document.getElementById("nh-sr-style")) return;
    var st = document.createElement("style");
    st.id = "nh-sr-style";
    st.textContent =
      ".headless-modal{width:460px !important;max-width:96vw !important;height:92vh !important;max-height:92vh !important;" +
      "top:50% !important;left:50% !important;right:auto !important;bottom:auto !important;transform:translate(-50%,-50%) !important;" +
      "border-radius:16px !important;overflow:hidden !important;box-shadow:0 30px 90px rgba(0,0,0,.5) !important;}" +
      "#headless-iframe{width:100% !important;height:100% !important;border:0 !important;}" +
      // Shiprocket-only page: Shiprocket collects contact/address/payment, so hide the embedded
      // form's step tracker + steps 2-4. Only the pack picker + its (relabelled) Buy Now remain.
      "#order .steps-bar{display:none !important;}" +
      "#order fieldset.step[data-step=\"2\"],#order fieldset.step[data-step=\"3\"],#order fieldset.step[data-step=\"4\"]{display:none !important;}";
    (document.head || document.documentElement).appendChild(st);
  })();
  // relabel the pack step's "Continue" -> "Buy Now" (it opens Shiprocket via the interceptor)
  (function trimForm() {
    function relabel() {
      var b = document.querySelector('#order fieldset[data-step="1"] [data-next]');
      if (b) { b.textContent = "Buy Now"; return true; }
      return false;
    }
    if (!relabel()) {
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", relabel);
      else setTimeout(relabel, 300);
    }
  })();
  function closeCheckout() {
    var c = document.getElementById("fastrr-main-container");
    if (c) c.style.display = "none";
    document.documentElement.style.overflow = ""; document.body.style.overflow = "";
  }
  /* The visible ✕ was removed on the owner's instruction — a close button sitting on top of the
     checkout is an invitation to leave it. The escape hatches STAY, just unlabelled: click the dim
     backdrop outside the card, or press Escape. Something has to remain, because Shiprocket's card
     carries no close of its own; with nothing at all, a shopper whose payment fails is stuck in a
     full-screen overlay and can only reload — which drops the cart and reads as a broken site.
     To seal it completely, delete this function and the Escape handler below. */
  function ensureCloseButton() {
    var c = document.getElementById("fastrr-main-container");
    if (!c || c.style.display === "none" || c.__nhBackdropBound) return;
    c.__nhBackdropBound = true;
    c.addEventListener("click", function (e) { if (e.target === c) closeCheckout(); });
  }
  document.addEventListener("keydown", function (e) {
    if ((e.key === "Escape" || e.keyCode === 27)) closeCheckout();
  });
  // watch for the checkout container appearing (Shiprocket injects it after addToCart)
  try {
    new MutationObserver(function () { ensureCloseButton(); }).observe(document.body, { childList: true, subtree: true });
  } catch (e) { setInterval(ensureCloseButton, 800); }

  /* ---- Capture the checkout funnel (cross-origin iframe -> we can't read fields, but Shiprocket
     broadcasts milestone events via postMessage). Deep-scan each event for phone/address/etc and
     forward to /api/shiprocket/track so an abandoned Shiprocket checkout is still captured. ---- */
  function deepFind(obj, test, depth) {
    if (obj == null || depth > 6) return "";
    if (typeof obj === "string" || typeof obj === "number") return "";
    for (var k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      var v = obj[k];
      if ((typeof v === "string" || typeof v === "number") && test(k, String(v))) return String(v);
      if (typeof v === "object") { var r = deepFind(v, test, (depth || 0) + 1); if (r) return r; }
    }
    return "";
  }
  var lastSent = "";
  function capture(payload) {
    var digits = function (s) { return String(s || "").replace(/\D/g, ""); };
    var phoneRaw = deepFind(payload, function (k, v) { return /phone|mobile|contact/i.test(k) && digits(v).length >= 10; }, 0);
    var phone = digits(phoneRaw).slice(-10);
    var pincode = digits(deepFind(payload, function (k, v) { return /pincode|postal|\bzip/i.test(k) && digits(v).length === 6; }, 0)).slice(0, 6);
    /* Address, tried in priority order rather than as one broad regex — deepFind returns the FIRST
       key it meets while walking the object, not the best one, so a single wide pattern can hand
       back "area" when the real street line was sitting one key later. A saved/auto-filled address
       on a returning customer only ever arrives inside one of these. */
    var firstOf = function (pats) {
      for (var i = 0; i < pats.length; i++) {
        var hit = deepFind(payload, function (k) { return pats[i].test(k); }, 0);
        if (hit) return hit;
      }
      return "";
    };
    var addr = firstOf([/^(address|address_?1|addressline_?1?)$/i, /^(line_?1|street)$/i,
                        /^(house|flat|building|premise)$/i, /^(locality|area|sector|colony)$/i]);
    var line2 = firstOf([/^(line_?2|address_?2|landmark)$/i]);
    var city = deepFind(payload, function (k) { return /^city$/i.test(k); }, 0);
    var state = deepFind(payload, function (k) { return /^state$/i.test(k); }, 0);
    var email = deepFind(payload, function (k, v) { return /email/i.test(k) && /@/.test(v); }, 0);
    /* CUSTOMER name only. A bare "name" key also exists on the cart ITEM and on address
       sub-objects, so this used to pick up "Shilajit Resin AshwaGold" and "Bombay" and send those
       to the abandoned-cart WhatsApp as the shopper's name. Take the explicit customer keys first;
       fall back to a bare "name" only when it is not our product/brand and not the city or state
       we just read off the same payload. */
    var name = deepFind(payload, function (k) { return /^(full_?name|first_?name|customer_?name|fname)$/i.test(k); }, 0);
    if (!name) {
      var bare = deepFind(payload, function (k, v) {
        return /^name$/i.test(k) && !/shilajit|ashwagold|nutriherbs|resin|pack|jar|\bgm?\b/i.test(v);
      }, 0);
      if (bare && bare !== city && bare !== state) name = bare;
    }
    var variant = digits(deepFind(payload, function (k, v) { return /variant/i.test(k) && /^9000000000\d\d$/.test(digits(v)); }, 0));
    var pack = variant ? variant.slice(-2).replace(/^0/, "") : "";  // 900000000010 -> "10"
    var token = deepFind(payload, function (k) { return /cart_?token|checkout token|cart_?id|cart-resume-id/i.test(k); }, 0);
    if (!phone && !addr) return;  // nothing worth persisting yet
    var body = { token: token, phone: phone, pincode: pincode, address: [addr, line2].filter(Boolean).join(", "),
      city: city, state: state, email: email, name: name, pack: pack, event: (payload && payload.event) || "",
      // the page the shopper is actually on — the checkout now lives on /ashwagold-10g, not only
      // /shiprocket, and the server used to file every cart under the latter
      page: location.pathname,
      /* The site tracker's own session id (app.js keeps it in localStorage). Every source / tier /
         landing-page lookup resolves an order through this; a Shiprocket cart has no other link to
         the visit that produced it, so without this the order carries no ad attribution and shows
         up as "Other" — Meta read 0 on the first morning this checkout took the live ad traffic. */
      visitSid: (function () { try { return localStorage.getItem("nh_sid") || ""; } catch (e) { return ""; } })() };
    var sig = JSON.stringify(body);
    if (sig === lastSent) return;   // dedupe identical repeats
    lastSent = sig;
    try { fetch("/api/shiprocket/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: sig, keepalive: true }); } catch (e) {}
  }
  /* ---- ?srdebug=1 : print the SHAPE of every Shiprocket message — key paths and types, never
     values. The checkout runs in a cross-origin iframe, so these broadcasts are the only thing we
     can see; guessing key names from the outside is exactly how "Bombay" ended up as a customer
     name. Open /shiprocket?srdebug=1, run a checkout with a SAVED address, and the console lists
     precisely which keys arrive at each step, so the patterns above can be widened against
     evidence. No customer data leaves the browser. ---- */
  var SR_DEBUG = /[?&]srdebug=1/.test(location.search);
  function shapeOf(o, prefix, out, depth) {
    if (o == null || depth > 6 || out.length > 150) return out;
    for (var k in o) {
      if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
      var v = o[k], p = prefix ? prefix + "." + k : k;
      if (v && typeof v === "object") shapeOf(v, p, out, depth + 1);
      else out.push(p + ":" + (typeof v));
    }
    return out;
  }

  window.addEventListener("message", function (e) {
    if (!/pickrr\.com|shiprocket/i.test(e.origin || "")) return;
    var d = e.data; if (!d) return;
    try {
      if (typeof d === "string") { try { d = JSON.parse(d); } catch (e2) { return; } }
      // the custom-listener channel wraps its payload as a JSON string in d.data
      var inner = d;
      if (d.data && typeof d.data === "string") { try { inner = JSON.parse(d.data); } catch (e3) { inner = d; } }
      if (SR_DEBUG) { try { console.log("[srdebug]", (d && d.event) || "(no event)", shapeOf(inner, "", [], 0).join("  ")); } catch (e4) {} }
      capture(inner); capture(d);
    } catch (err) { /* never break the page */ }
  });

  /* ---- Warm the checkout SDK on purchase intent so the FIRST Buy click opens in <1s ----
     ensureFastrr() is idempotent. This used to run on idle-after-load, i.e. for EVERY pageview.
     The Fastrr bundle is ~790 KB (nodeModules + main + two chunks + css) and it pulls its own
     gtag in behind it, so every bounce paid ~940 KB for a checkout it never opened, and the boot
     landed inside the TBT window.

     The trigger is now the same "about to buy" signal the token prefetch already uses — the pack
     picker coming into view, or a pack being chosen. #order sits high on this page, so anyone who
     is actually going to buy still has the SDK warm well before they reach the button, and the
     click path itself (hero/nav/sticky Buy, line ~182) calls ensureFastrr() directly anyway. */
  var _warmed = false;
  function warmCheckoutSdk() { if (_warmed) return; _warmed = true; try { ensureFastrr(); } catch (e) {} }

  /* ---- Prefetch the checkout token on purchase intent so Buy Now opens instantly ----
     Trigger on: (a) the shopper changing/selecting a pack, and (b) the pack picker (#order)
     scrolling into view. Both mean "about to buy", so the token (the multi-second cold call) is
     minted in the background and ready by click time. We do NOT prefetch on bare pageview, to
     avoid minting empty Shiprocket carts for visitors who never reach the order form. */
  document.addEventListener("change", function (e) {
    if (e.target && e.target.name === "pack") { warmCheckoutSdk(); try { prefetchToken(selectedPack()); } catch (e2) {} }
  });
  function watchOrderSection() {
    var order = document.getElementById("order");
    if (!order) return;
    var done = false;
    var kick = function () { if (done) return; done = true; warmCheckoutSdk(); try { prefetchToken(selectedPack()); } catch (e) {} };
    try {
      var io = new IntersectionObserver(function (ents) {
        if (ents.some(function (x) { return x.isIntersecting; })) { kick(); io.disconnect(); }
      }, { rootMargin: "300px" }); // fire a bit before it's fully on-screen
      io.observe(order);
    } catch (e) { kick(); } // no IO support -> just prefetch once
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchOrderSection);
  else watchOrderSection();
})();
