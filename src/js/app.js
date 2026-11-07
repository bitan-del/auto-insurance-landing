/* ==========================================================================
   NUTRIHERBS — Shilajit AshwaGold landing page logic
   - smooth scroll, sticky nav, scroll-reveal
   - multi-step order form (validation, summary, submit)
   - WhatsApp consultation popup (exit-intent + form-abandonment)
   --------------------------------------------------------------------------
   CONFIG — change these to wire the page to your real channels.
   ========================================================================== */
const CONFIG = {
  // WhatsApp number in international format, digits only (e.g. 91 + 10-digit).
  whatsappNumber: "918588088955",
  whatsappText: "Hi Nutriherbs, I'd like a free consultation about Shilajit AshwaGold",

  // Backend endpoints (served by server/server.js). Relative paths work when the
  // Node server serves this page. They fail silently if the backend is not running,
  // so the page still works as a static preview.
  leadEndpoint: "/api/lead",     // partial / abandoned-cart capture
  orderEndpoint: "/api/order",   // completed orders

  // Pack labels for the order summary.
  packLabels: { "10": "10 Gram", "20": "20 Gram", "50": "50 Gram" },

  // Online-payment discount (rupees) — legacy; pricing now uses codFee below.
  onlineDiscount: 50,
  // COD delivery charge (rupees). Base/data-price = the online product price; COD adds this.
  // Mirrored in server/shiprocket.js SR_VARIANTS, where the Shiprocket checkout carries a single
  // baked-in price per pack (base + this fee). Move both together or the two checkouts disagree.
  codFee: 150,

  // Consultation popup: show once per session at this scroll depth (%), or on exit intent.
  popupScrollPercent: 70,
};

const INR = (n) => "₹" + Number(n).toLocaleString("en-IN");

// Load Razorpay checkout.js only when a prepaid payment actually starts (perf:
// keeps the third-party script off the initial page load / LCP path).
let _rzpLoading;
function ensureRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  if (_rzpLoading) return _rzpLoading;
  _rzpLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("Razorpay script failed to load"));
    document.head.appendChild(s);
  });
  return _rzpLoading;
}

/* ==========================================================================
   META (FACEBOOK) PIXEL — funnel events for ad optimization.
   The base loader lives in <head> (fires PageView). This module wires
   conversion events to the EXISTING checkout steps without altering their
   logic. Advanced Matching values (name / phone / email / city / state /
   pincode) are passed raw and SHA-256-hashed by fbq in the browser before
   they leave the device — used for match rate + future location targeting.
   Every call is guarded so a blocked or missing pixel can never break
   checkout.
   ========================================================================== */
/* The pixel this page reports to. Only fbEnrichMatch() uses it, and it re-inits the pixel to
   attach advanced matching — so a hardcoded id here would re-init the NUTRIHERBS pixel on a page
   serving a different brand, and every event after that point would be delivered to BOTH. That is
   exactly what happened on vedroots.shop: the HTML swap changed the inline init, this constant did
   not, and the submit event landed on both pixels. Alt domains set window.NH_PIXEL_ID in <head>
   (before this file runs, which is deferred), so it wins; everywhere else the default applies. */
const FB_PIXEL_ID = (typeof window !== "undefined" && window.NH_PIXEL_ID) || "__META_PIXEL_ID__";

// Static product descriptors per pack. Price/MRP are read live from the DOM
// (data-price/data-mrp) so they stay correct if pricing changes.
const FB_PACKS = {
  "10": { sku: "NH-AG-10G", name: "10 Gram",  grams: 10, months: 1, perDay: 12 },
  "20": { sku: "NH-AG-20G", name: "20 Gram", grams: 20, months: 2, perDay: 8  },
  "50": { sku: "NH-AG-50G", name: "50 Gram", grams: 50, months: 5, perDay: 7  },
  /* Titanik Horse Gold (/titanik-horse-gold) packs are BOTTLE COUNTS, so they share this
     table without colliding with the AshwaGold gram packs above. One bottle = 30 capsules =
     15 days at two a day. `grams` carries the CAPSULE COUNT here, which is what the order
     summary prints. Without these rows the pixel reports content_ids: [undefined]. */
  "1": { sku: "NH-TH-30", name: "1 Bottle",  grams: 30, months: 1, perDay: 47 },
  "2": { sku: "NH-TH-60", name: "2 Bottles", grams: 60, months: 1, perDay: 43 },
  "3": { sku: "NH-TH-90", name: "3 Bottles", grams: 90, months: 2, perDay: 42 },
};

const fbReady = () => typeof window.fbq === "function";

// Merge more Advanced Matching params into the pixel (fbq hashes these in-browser).
function fbEnrichMatch(match) {
  if (!fbReady()) return;
  const clean = {};
  Object.keys(match).forEach((k) => {
    const v = match[k];
    if (v != null && String(v).trim() !== "") clean[k] = String(v).trim().toLowerCase();
  });
  if (Object.keys(clean).length) { try { window.fbq("init", FB_PIXEL_ID, clean); } catch (e) {} }
}

function fbTrack(event, params, custom) {
  if (!fbReady()) return;
  try { window.fbq(custom ? "trackCustom" : "track", event, params || {}); } catch (e) {}
}

// Pack currently chosen in the picker, read from the DOM so prices stay live.
// Module-level (not inside initFbPixel) because shiprocket.js needs it too.
function fbSelectedPack() {
  const el = document.querySelector('input[name="pack"]:checked');
  if (!el) return null;
  const meta = FB_PACKS[el.value] || {};
  return { ...meta, value: el.value, price: Number(el.dataset.price) || 0, mrp: Number(el.dataset.mrp) || 0 };
}

function fbContents(p) {
  return {
    content_type: "product",
    content_ids: [p.sku],
    content_name: p.name,
    contents: [{ id: p.sku, quantity: 1, item_price: p.price }],
    num_items: 1,
    value: p.price,
    currency: "INR",
  };
}

/* PIXEL OWNERSHIP (decided by the owner, 2026-07-30): our pages own PageView, ViewContent
   and AddToCart. InitiateCheckout, AddPaymentInfo and Purchase belong to Fastrr, which
   sends them from its own checkout — so nothing here may fire those, or Meta counts each
   one twice on the same pixel id.

   ViewContent fires on page load. AddToCart cannot fire from initFbPixel's step handlers on
   the Fastrr page (shiprocket.js stops the CTA click with stopImmediatePropagation before
   they run), so shiprocket.js drives it through this handle on the Buy Now press. */
window.NH_FB = { pack: fbSelectedPack, contents: fbContents, track: fbTrack, enrich: fbEnrichMatch };

// order.html loads this same script AND has its own pack picker, so when it is opened
// as the order-modal iframe it would report a SECOND ViewContent for one real visit.
// Same reasoning as nhEffectivePage() below: embedded means the parent page owns the event.
function nhIsEmbedded() {
  try {
    if (new URLSearchParams(location.search).get("embed") === "1") return true;
    return window.self !== window.top;
  } catch (e) { return true; } // cross-origin top access threw -> we are framed
}

function initFbViewContent() {
  if (!fbReady() || nhIsEmbedded()) return;
  /* A page can opt out. vedroots.shop fires its own pixel and wants exactly PageView +
     InitiateCheckout — an extra ViewContent there would be a third event nobody asked for.
     Absent the flag (every Nutriherbs page) this is unchanged. */
  if (window.NH_ALT_EVENTS && window.NH_ALT_EVENTS.viewContent === false) return;
  const p = fbSelectedPack();
  // No pack picker on a page (e.g. a policy page) -> nothing meaningful to report.
  if (!p) return;
  fbTrack("ViewContent", fbContents(p));
}

function initFbPixel() {
  const form = document.getElementById("orderForm");
  if (!form || !fbReady()) return;

  const activeStep = () => Number(form.querySelector(".step.is-active")?.dataset.step || 0);
  const val = (name) => (form.querySelector(`[name="${name}"]`)?.value || "").trim();
  const selectedPack = () => {
    const el = form.querySelector('input[name="pack"]:checked');
    if (!el) return null;
    const meta = FB_PACKS[el.value] || {};
    return { ...meta, value: el.value, price: Number(el.dataset.price) || 0, mrp: Number(el.dataset.mrp) || 0 };
  };
  const fired = {};

  form.querySelectorAll("[data-next]").forEach((btn) => {
    // Capture phase records the step BEFORE the existing handler validates +
    // advances; the timeout then checks whether we actually moved forward, so
    // events only fire on a successful, validated "Continue".
    btn.addEventListener("click", () => {
      const from = activeStep();
      setTimeout(() => {
        const to = activeStep();
        if (to <= from) return; // validation failed → no advance → no event

        if (from === 1) {
          const p = selectedPack();
          if (p) fbTrack("AddToCart", {
            content_type: "product",
            content_ids: [p.sku],
            content_name: p.name,
            contents: [{ id: p.sku, quantity: 1, item_price: p.price }],
            num_items: 1,
            value: p.price,
            currency: "INR",
            pack_grams: p.grams,
            pack_months: p.months,
            mrp: p.mrp,
            discount_pct: p.mrp ? Math.round((1 - p.price / p.mrp) * 100) : 0,
            per_day_price: p.perDay,
          });
        } else if (from === 2 && !fired.lead) {
          fired.lead = true;
          const phone = val("phone");
          const parts = val("fullName").split(" ");
          fbEnrichMatch({
            em: val("email"),
            ph: phone ? "91" + phone : "",
            fn: parts[0] || "",
            ln: parts.slice(1).join(" "),
          });
          const p = selectedPack();
          fbTrack("Lead", {
            content_name: p ? p.name : undefined,
            content_ids: p ? [p.sku] : undefined,
            value: p ? p.price : undefined,
            currency: "INR",
            lead_type: "checkout_contact",
          });
        } else if (from === 3 && !fired.addr) {
          fired.addr = true;
          fbEnrichMatch({ ct: val("city"), st: val("state"), zp: val("pincode"), country: "in" });
          const p = selectedPack();
          fbTrack("AddAddressInfo", {
            city: val("city"),
            state: val("state"),
            zip: val("pincode"),
            content_name: p ? p.name : undefined,
            value: p ? p.price : undefined,
            currency: "INR",
          }, true); // custom event
          // Address done -> moving to payment = checkout initiated. Standard event.
          fbTrack("InitiateCheckout", {
            content_type: "product",
            content_ids: p ? [p.sku] : undefined,
            content_name: p ? p.name : undefined,
            contents: p ? [{ id: p.sku, quantity: 1, item_price: p.price }] : undefined,
            num_items: 1,
            value: p ? p.price : undefined,
            currency: "INR",
          });
        }
      }, 0);
    }, true); // capture phase
  });
}

// Stash a Purchase payload right before redirecting to a thank-you page; the
// thank-you page reads it, fires Purchase on its own URL (cod vs prepaid), and
// clears it. Done this way so Purchase fires on the post-conversion page (most
// reliable) and the two URLs naturally segregate the two custom data sets.
function fbStashPurchase(method, data, total, orderId, paymentId) {
  const meta = FB_PACKS[data.pack];
  if (!meta) return;
  const payload = {
    payment_method: method, // 'cod' | 'prepaid'
    order_id: orderId || "",
    payment_id: paymentId || "",
    content_ids: [meta.sku],
    content_name: meta.name,
    contents: [{ id: meta.sku, quantity: 1, item_price: total }],
    num_items: 1,
    value: total,
    currency: "INR",
    pack_grams: meta.grams,
    pack_months: meta.months,
    ts: Date.now(),
    match: {
      em: (data.email || "").trim(),
      ph: data.phone ? "91" + String(data.phone).trim() : "",
      fn: (data.fullName || "").split(" ")[0] || "",
      ln: (data.fullName || "").split(" ").slice(1).join(" "),
      ct: (data.city || "").trim(),
      st: (data.state || "").trim(),
      zp: (data.pincode || "").trim(),
      country: "in",
    },
  };
  try { localStorage.setItem("nh_purchase", JSON.stringify(payload)); } catch (e) {}
}

/* This file is shared by pages of different SHAPES — the two full order pages, and lead-capture
   pages with no address form at all. A flat call list meant the first init that tripped over a
   missing element killed every init below it, and the page still rendered, so nothing looked
   wrong: /titanik-horse-gold shipped with no visit tracking, no ViewContent, dead review-video
   buttons and no nh_sid (which then cost a real lead — /api/lead rejects an empty sessionId).
   Each init now fails alone and says so, in the console and in the server log via
   /api/client-error, so the next page-shape mismatch is visible instead of silent.
   Order is unchanged: initVisitTracking stays last so a visit is only recorded once the page
   has finished wiring up. */
function nhBoot(name, fn) {
  try { fn(); }
  catch (e) {
    console.error("[init] " + name + " failed:", e);
    try {
      const b = JSON.stringify({
        msg: "init " + name + ": " + String((e && e.message) || e).slice(0, 200),
        url: location.pathname,
        stack: e && e.stack ? String(e.stack).slice(0, 400) : "",
      });
      if (navigator.sendBeacon) navigator.sendBeacon("/api/client-error", b);
    } catch (_) { /* reporting is best-effort; never let it mask the original failure */ }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  // #year is absent on some pages too — it used to be an unguarded first line here.
  nhBoot("year", () => { const y = document.getElementById("year"); if (y) y.textContent = new Date().getFullYear(); });
  nhBoot("buildWhatsAppLinks", buildWhatsAppLinks);
  nhBoot("initSmoothScroll", initSmoothScroll);
  nhBoot("initStickyNav", initStickyNav);
  nhBoot("initReveal", initReveal);
  nhBoot("initHeroScene", initHeroScene);
  nhBoot("initHeroCarousel", initHeroCarousel);
  nhBoot("initStateOptions", initStateOptions);
  nhBoot("initOrderForm", initOrderForm);
  nhBoot("initLeadTracking", initLeadTracking);
  nhBoot("initWhatsAppPopup", initWhatsAppPopup);
  nhBoot("initLazyPosters", initLazyPosters);
  nhBoot("initSectionVideo", initSectionVideo);
  nhBoot("initUgcVideos", initUgcVideos);
  nhBoot("initStepVideos", initStepVideos);
  nhBoot("initLiveViewers", initLiveViewers);
  nhBoot("initFacilityVideo", initFacilityVideo);
  nhBoot("initPolicyModals", initPolicyModals);
  nhBoot("initStickyBuy", initStickyBuy);
  nhBoot("initFbPixel", initFbPixel);
  nhBoot("initFbViewContent", initFbViewContent);
  nhBoot("initLocate", initLocate);
  nhBoot("initPincodeAutofill", initPincodeAutofill);
  nhBoot("initEmailToggle", initEmailToggle);
  nhBoot("initVisitTracking", initVisitTracking);
});

/* ==========================================================================
   HERO IMAGE CAROUSEL — used by both landing pages (#heroCarousel). Slide 1 is
   the page's lead visual (the interactive scene on the classic page, the product
   shot on /light); the rest are product marketing tiles. Vanilla, no deps; dots,
   arrows, swipe, 4.5s auto-advance (pauses on hover / hidden tab / reduced-motion).
   Guarded: no-ops on pages without #heroCarousel.
   ========================================================================== */
function initHeroCarousel() {
  const root = document.getElementById("heroCarousel");
  if (!root) return;
  const track = root.querySelector(".hero-carousel__track");
  const slides = Array.prototype.slice.call(root.querySelectorAll(".hero-carousel__slide"));
  const dotsWrap = document.getElementById("heroCarouselDots");
  if (!track || !slides.length || !dotsWrap) return;
  const n = slides.length;
  let i = 0, timer = null;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Warm a slide's image (so rotating never reveals a blank tile). Idempotent.
  // Native loading="lazy" is unreliable inside a translateX track (off-screen slides
  // aren't near the viewport), which is why slides are preloaded in JS instead.
  const warm = (s) => {
    const im = s && s.querySelector("img");
    if (!im || im.dataset.warmed) return;
    im.dataset.warmed = "1";
    im.loading = "eager";
    // Slides 2..n ship with data-src/data-srcset (no src) so the browser can't fetch them
    // during parse; warming promotes them. Slide 1 keeps a real src (LCP visual).
    // srcset goes on FIRST — setting src while srcset is still absent makes the browser
    // start the full-size fetch, then throw it away when srcset lands a moment later.
    const ss = im.getAttribute("data-srcset");
    if (ss && !im.getAttribute("srcset")) im.setAttribute("srcset", ss);
    const u = im.getAttribute("src") || im.getAttribute("data-src");
    if (u && !im.getAttribute("src")) im.src = u;
  };
  // Slide 1 is the LCP visual — warm it now. The other ~500 KB of tiles wait for the LOAD
  // event, not just idle: idle alone fires as soon as the main thread quiets down, which on a
  // quick connection was ~135ms — still inside the LCP window, so all five tiles went down the
  // same pipe and the LCP image got a fifth of the bandwidth. After load they cost nothing, and
  // they are still there long before the 4.5s auto-advance needs slide 2. go() warms its target
  // just-in-time as a safety net, so an early swipe is covered either way.
  warm(slides[0]);
  const warmRest = () => slides.slice(1).forEach(warm);
  const scheduleWarmRest = () => {
    if ("requestIdleCallback" in window) requestIdleCallback(warmRest, { timeout: 2000 });
    else setTimeout(warmRest, 600);
  };
  if (document.readyState === "complete") scheduleWarmRest();
  else window.addEventListener("load", scheduleWarmRest);

  slides.forEach((_, k) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", "Go to slide " + (k + 1));
    b.addEventListener("click", () => go(k, true));
    dotsWrap.appendChild(b);
  });
  const dots = Array.prototype.slice.call(dotsWrap.children);

  function render() {
    track.style.transform = "translateX(-" + (i * 100) + "%)";
    dots.forEach((d, k) => d.classList.toggle("is-active", k === i));
  }
  function go(k, user) { i = (k + n) % n; warm(slides[i]); warm(slides[(i + 1) % n]); render(); if (user) restart(); }
  function restart() { if (reduce) return; if (timer) clearInterval(timer); timer = setInterval(() => go(i + 1), 4500); }

  const next = root.querySelector(".hero-carousel__arrow--next");
  const prev = root.querySelector(".hero-carousel__arrow--prev");
  if (next) next.addEventListener("click", () => go(i + 1, true));
  if (prev) prev.addEventListener("click", () => go(i - 1, true));

  // swipe (snap on release; never blocks vertical scroll or the scene's own pointer FX)
  let x0 = null;
  root.addEventListener("pointerdown", (e) => { x0 = e.clientX; });
  root.addEventListener("pointerup", (e) => {
    if (x0 === null) return;
    const dx = e.clientX - x0;
    if (Math.abs(dx) > 40) go(dx < 0 ? i + 1 : i - 1, true);
    x0 = null;
  });
  root.addEventListener("pointercancel", () => { x0 = null; });

  root.addEventListener("mouseenter", () => { if (timer) clearInterval(timer); });
  root.addEventListener("mouseleave", restart);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { if (timer) clearInterval(timer); } else restart();
  });

  render();
  restart();
}

// When this page is embedded as the order-modal iframe (e.g. opened from the
// AshwaGold "Buy Now"), attribute analytics + the order to the PARENT landing page
// (document.referrer), not to /order. This way each landing page's funnel and
// conversions roll up to the page that actually drove the sale, instead of a
// confusing standalone "/order" bucket. Opened directly (not embedded) -> own URL.
function nhEffectivePage() {
  try {
    const qp = new URLSearchParams(location.search);
    if (qp.get("embed") === "1") return qp.get("ppage") || document.referrer || location.href; // explicit parent path
    if (window.self !== window.top && document.referrer) return document.referrer;
  } catch (e) { if (document.referrer) return document.referrer; }
  return location.href;
}

// Query params appended to the thank-you-cod/thank-you-prepaid redirect so that page
// can (a) look like a continuation of the Light page instead of jarringly switching to
// the dark classic theme, and (b) send "back to home" to the actual landing page the
// customer was on, not always the classic "/" root.
function nhThankYouParams() {
  let path = location.pathname;
  try { path = (window.top || window).location.pathname || path; } catch (e) {}
  const isLight = /^\/(ashwagold-10g|light)(\/|$)/i.test(path);
  const home = isLight ? "/ashwagold-10g" : "/";
  return (isLight ? "&theme=light" : "") + "&home=" + encodeURIComponent(home);
}

/* ==========================================================================
   VISIT ANALYTICS — lightweight pageview / heartbeat / funnel-step tracking.
   Powers the admin's live-visitor count, date-wise traffic, funnel/CTR and
   IP-geo of anonymous visitors. Uses the SAME session id as lead-tracking so
   a visit can be tied to its lead/order. Best-effort; never blocks the page.
   ========================================================================== */
function initVisitTracking() {
  const sid = getSessionId();
  const q = new URLSearchParams(location.search);
  const utm = {
    utm_source: q.get("utm_source") || "",
    utm_medium: q.get("utm_medium") || "",
    utm_campaign: q.get("utm_campaign") || "",
    utm_term: q.get("utm_term") || "",
    utm_content: q.get("utm_content") || "",
    fbclid: q.get("fbclid") || "",
    gclid: q.get("gclid") || "",
    msclkid: q.get("msclkid") || "",
  };
  const form = document.getElementById("orderForm");
  const activeStep = () => Number(form && form.querySelector(".step.is-active") && form.querySelector(".step.is-active").dataset.step || 0);
  let maxReached = 0; // 0=landed, 1=pack selected, 2=contact, 3=address, 4=payment
  const bump = (n) => { if (n > maxReached) maxReached = n; };

  // max scroll depth (% of page) — a lightweight "how far down did they get" signal
  let maxScroll = 0;
  const onScroll = () => {
    const h = document.documentElement;
    const denom = (h.scrollHeight - h.clientHeight) || 1;
    const pct = Math.round(((window.scrollY || h.scrollTop || 0) / denom) * 100);
    if (pct > maxScroll) maxScroll = Math.min(100, pct);
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  // per-section attention: +1s/sec to whichever section is centred in the viewport, so we
  // learn where each visitor lingered ("got stuck thinking") before ordering or leaving.
  const SECTIONS = [
    ["#hero", "Hero"], ["#benefits", "Benefits"], ["#about", "About"], ["#science", "Science"],
    ["#ingredients", "Ingredients"], [".section.howto", "How to use"], ["#reviews", "Reviews"],
    ["#proof", "Proof"], ["#voices", "Written reviews"], ["#order", "Order form"], ["#faq", "FAQ"], [".finalcta", "Final CTA"],
  ];
  const dwell = {};
  let lastSection = "";
  let waClicks = 0;
  const activeSection = () => {
    const mid = window.innerHeight / 2;
    for (const [sel, label] of SECTIONS) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.top <= mid && r.bottom >= mid) return label;
    }
    return lastSection;
  };
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    const s = activeSection();
    if (s) { dwell[s] = (dwell[s] || 0) + 1; lastSection = s; }
  }, 1000);
  // bailed to WhatsApp = clicked any wa.me link or the WA widget/FAB
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href*="wa.me"], a[href*="api.whatsapp"], .wa-fab, #waFab, #waPopCta, .btn--wa');
    if (a) { waClicks++; send("wa", true); }
  }, true);

  // device fingerprint signals: screen geometry (logical CSS px) + DPR — maps to iPhone
  // models server-side and disambiguates Android tablets/phones.
  let screenInfo = null;
  try { screenInfo = { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 }; } catch (e) {}
  // UA Client Hints give the real device model on Android Chromium (e.g. "SM-G991B")
  // + precise OS version. Async, so fetch once and re-send when it resolves.
  let uaData = null;
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(["model", "platform", "platformVersion", "fullVersionList"])
        .then(function (h) { uaData = h; send("device"); }).catch(function () {});
    }
  } catch (e) {}

  const send = (event, beacon) => {
    const body = JSON.stringify({
      sessionId: sid, event, step: maxReached, scroll: maxScroll,
      sections: dwell, last_section: lastSection, wa_clicks: waClicks,
      page: nhEffectivePage(), referrer: document.referrer || "",
      ua: navigator.userAgent, screen: screenInfo, uaData: uaData,
      utm_source: utm.utm_source, utm_medium: utm.utm_medium, utm_campaign: utm.utm_campaign,
      utm_term: utm.utm_term, utm_content: utm.utm_content, fbclid: utm.fbclid,
      gclid: utm.gclid, msclkid: utm.msclkid,
    });
    try {
      if (beacon && navigator.sendBeacon) navigator.sendBeacon("/api/track", new Blob([body], { type: "application/json" }));
      else fetch("/api/track", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
    } catch { /* ignore */ }
  };

  send("pageview");
  // selecting a pack = real engagement (step 1); step 1 is otherwise active by default
  if (form) form.addEventListener("change", (e) => { if (e.target && e.target.name === "pack") { bump(1); send("step"); } });
  // advancing the form to contact/address/payment
  if (form) new MutationObserver(() => { const s = activeStep(); if (s >= 2) { bump(s); send("step"); } })
    .observe(form, { attributes: true, subtree: true, attributeFilter: ["class"] });
  // keep "live" status fresh while the tab is visible
  setInterval(() => { if (document.visibilityState === "visible") send("heartbeat"); }, 25000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") send("heartbeat"); });
  window.addEventListener("pagehide", () => send("exit", true));
}

/* ---------- sticky mobile order bar ----------
   Persistent bottom Order bar on mobile (CSS hides it on desktop). While the order
   form is on screen the bar MORPHS into the current step's CTA — it sits exactly
   where the form's own Continue button gets visually buried, so instead of hiding
   the way forward it BECOMES the way forward: "Continue → …" on steps 1-3, "Place
   Order" on step 4, then disappears on the success screen. Everywhere else it's the
   usual "Order Now" that scrolls to the form. ---------- */
function initStickyBuy() {
  const bar = document.getElementById("stickyBuy");
  if (!bar) return;
  bar.classList.add("is-visible");

  const btn = bar.querySelector(".sticky-buy__btn");
  const form = document.getElementById("orderForm");
  const order = document.getElementById("order");
  const success = document.getElementById("orderSuccess");
  if (!btn || !form || !order) return;

  const defaultLabel = btn.innerHTML;
  let formMode = false;

  const activeStepEl = () => form.querySelector(".step.is-active");
  // small inline icons (stroke = currentColor, sized by .sticky-buy__btn svg CSS)
  const ic = (paths) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + "</svg>";
  const IC_ARROW = ic('<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>');
  const IC_USER  = ic('<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>');
  const IC_HUT   = ic('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>');
  const IC_LOCK  = ic('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>');
  const IC_CHECK = ic('<path d="M20 6 9 17l-5-5"/>');
  const stepLabel = () => {
    const step = Number(activeStepEl()?.dataset.step || 0);
    if (step === 1) return "Continue " + IC_ARROW;
    if (step === 2) return IC_USER + " Add contact details";
    if (step === 3) return IC_HUT + " Add Address";
    if (step === 4) {
      // tier partial-COD -> pay the advance now; COD -> "Complete Order"; online -> "Pay Securely"
      const adv = Number(window.__nhAdvance) || 0;
      if (adv > 0) return IC_LOCK + " ₹" + adv + " de kar confirm karein";
      const online = form.querySelector('input[name="payment"]:checked')?.value === "online";
      return online ? IC_LOCK + " Pay Securely" : IC_CHECK + " Complete Order";
    }
    return defaultLabel;
  };

  const update = () => {
    const done = success && !success.hidden;
    bar.classList.toggle("is-visible", !done); // order placed -> bar's job is over
    btn.innerHTML = formMode && !done ? stepLabel() : defaultLabel;
    // while on the form, distractions get out of the way (CSS fades the WhatsApp FAB)
    document.body.classList.toggle("nh-form-mode", formMode);
  };

  // In form mode a tap on the bar drives the form itself. Capture phase +
  // stopPropagation so the generic smooth-scroll anchor handler never runs.
  window.addEventListener("click", (e) => {
    if (!formMode) return;
    const hit = e.target && e.target.closest && e.target.closest("#stickyBuy");
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    const stepEl = activeStepEl();
    const go = stepEl && (stepEl.querySelector("[data-next]") || stepEl.querySelector('button[type="submit"]'));
    if (go) go.click();
    setTimeout(update, 60); // reflect the (possibly) advanced step
  }, true);

  // Form mode = the order section crosses the bar's zone at the bottom of the viewport
  // (i.e. the bar is visually sitting on top of the form). Plain scroll math instead of
  // an IntersectionObserver: deterministic, and IO callbacks proved unreliable here.
  const syncMode = () => {
    const r = order.getBoundingClientRect();
    const barTop = window.innerHeight - 90; // ~the bar's on-screen zone
    const m = r.top < barTop && r.bottom > barTop;
    if (m !== formMode) { formMode = m; update(); }
  };
  window.addEventListener("scroll", syncMode, { passive: true });
  window.addEventListener("resize", syncMode, { passive: true });
  new MutationObserver(() => { syncMode(); update(); }).observe(form, { attributes: true, subtree: true, attributeFilter: ["class", "hidden"] });
  form.addEventListener("change", update); // pack / payment radios change the label text
  syncMode();
  update();
}

/* ---------- "Inside our facility": load the YouTube embed only on click (keeps the page fast) ---------- */
function initFacilityVideo() {
  const media = document.getElementById("facilityVideo");
  if (!media) return;
  const btn = media.querySelector(".proof__play");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const id = media.getAttribute("data-yt");
    if (!id) return;
    const iframe = document.createElement("iframe");
    iframe.className = "proof__iframe";
    iframe.src = `https://www.youtube.com/embed/${id}?autoplay=1&rel=0&playsinline=1`;
    iframe.title = "Inside our facility — manufacturing video";
    iframe.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    iframe.allowFullscreen = true;
    media.innerHTML = "";
    media.appendChild(iframe);
  });
}

/* ---------- policy popups: the legal text opens in a dialog instead of navigating away ----------
   vedroots.shop is an ads front door that deliberately exposes ONE page, so /privacy-policy, /terms
   and /shipping-returns all 302 back to the landing page there — the footer's whole Legal column was
   dead on the domain the Titanik ads actually point at. Keeping the text in <template>s on the page
   fixes it on both hosts at once, keeps the visitor on the page, and needs no second file to
   rebrand: the alt-domain brand swap runs over the entire served HTML, so "Nutriherbs" inside these
   templates comes out "VedRoots" on vedroots.shop for free.

   The triggers keep their real href, so this is an enhancement, not a dependency — without JS, and
   for crawlers, they are still ordinary links to the standalone pages. */
function initPolicyModals() {
  const modal = document.getElementById("policy");
  if (!modal) return;
  const panel = modal.querySelector(".policy__panel");
  const titleEl = document.getElementById("policyTitle");
  const bodyEl = document.getElementById("policyBody");
  if (!panel || !titleEl || !bodyEl) return;
  let lastFocus = null;

  const close = () => {
    if (modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove("is-locked");
    bodyEl.innerHTML = "";                       // long policies should not sit in the DOM twice
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  };

  const open = (key, trigger) => {
    const tpl = document.getElementById("pol-" + key);
    if (!tpl || !tpl.content) return false;
    lastFocus = trigger || null;
    titleEl.textContent = tpl.getAttribute("data-title") || "";
    bodyEl.innerHTML = "";
    bodyEl.appendChild(tpl.content.cloneNode(true));
    modal.hidden = false;
    document.body.classList.add("is-locked");
    bodyEl.scrollTop = 0;
    bodyEl.focus();
    return true;
  };

  document.querySelectorAll("[data-policy]").forEach((a) => {
    a.addEventListener("click", (e) => {
      // Cmd/ctrl/middle-click still opens the standalone page in a new tab, as a link should.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
      if (open(a.getAttribute("data-policy"), a)) e.preventDefault();
    });
  });

  modal.querySelectorAll("[data-policy-close]").forEach((b) => b.addEventListener("click", close));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

  // Tab stays inside the dialog while it is open.
  panel.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const f = panel.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
}

/* ---------- "viewing right now" counter: drifts naturally within a believable band ---------- */
function initLiveViewers() {
  const el = document.getElementById("liveCount");
  if (!el) return;
  const MIN = 4080, MAX = 4960;
  let n;
  try { n = parseInt(sessionStorage.getItem("nh_lv"), 10); } catch (e) {}
  if (!n || n < MIN || n > MAX) n = MIN + Math.floor(Math.random() * (MAX - MIN));
  const render = () => { el.textContent = n.toLocaleString("en-IN"); try { sessionStorage.setItem("nh_lv", n); } catch (e) {} };
  render();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const tick = () => {
    // random walk, gently pulled toward the middle so it never drifts to an edge and sticks
    const mid = (MIN + MAX) / 2;
    const dir = Math.random() < (n > mid ? 0.58 : 0.42) ? -1 : 1;
    n = Math.max(MIN, Math.min(MAX, n + dir * (4 + Math.floor(Math.random() * 22))));
    render();
    setTimeout(tick, 2500 + Math.random() * 3800); // irregular 2.5–6.3s cadence
  };
  setTimeout(tick, 2800 + Math.random() * 2600);
}

/* ---------- UGC testimonial videos: click to play with sound (lazy) ---------- */
function initUgcVideos() {
  const cards = Array.from(document.querySelectorAll(".ugc__card"));
  if (!cards.length) return;
  const videos = cards.map((c) => c.querySelector(".ugc__video"));
  cards.forEach((card) => {
    const v = card.querySelector(".ugc__video");
    const start = () => {
      videos.forEach((o) => { if (o !== v) { o.pause(); o.closest(".ugc__card").classList.remove("is-playing"); } });
      v.preload = "auto";
      v.controls = true;
      v.muted = false;
      card.classList.add("is-playing");
      v.play().catch(() => {});
    };
    card.querySelector(".ugc__play").addEventListener("click", start);
    v.addEventListener("play", () => card.classList.add("is-playing"));
  });
}

/* ---------- lab b-roll: muted autoplay in view + optional sound control ---------- */
function initSectionVideo() {
  const v = document.querySelector(".split__video");
  if (!v) return;
  const media = v.closest(".split__media");
  const playBtn = document.querySelector(".split__play");
  if (!playBtn) return;
  // click to play with sound; the browser's native controls take over and auto-hide (same as the review videos)
  const start = () => {
    v.preload = "auto";
    v.controls = true;
    v.muted = false;
    v.volume = 1;
    v.play().catch(() => {});
  };
  playBtn.addEventListener("click", start);
  v.addEventListener("play", () => media && media.classList.add("is-playing"));
}

/* ---------- lazy <video> posters ----------
   A poster is NOT covered by loading="lazy" — the browser fetches it during parse no matter how
   far down the page the <video> sits. On the light page that was ~300 KB of JPEG (3 UGC reels,
   the lab clip, 3 how-to clips) downloading in the same instant as the hero tile and starving
   the LCP image. So those tags ship `data-poster` and this hands the real poster over shortly
   before the section is reached.

   Two triggers on purpose. The observer is the one that matters (poster is decoded before the
   section scrolls up); the idle-after-load sweep is the backstop, so a browser without
   IntersectionObserver — or a section revealed by something other than scrolling — still ends up
   with its poster instead of a black rectangle. hydrate() is idempotent, so both can fire. */
function initLazyPosters() {
  const vids = Array.from(document.querySelectorAll("video[data-poster]"));
  if (!vids.length) return;
  const hydrate = (v) => {
    const p = v.getAttribute("data-poster");
    if (!p) return;
    v.removeAttribute("data-poster");
    v.setAttribute("poster", p);
  };
  if ("IntersectionObserver" in window) {
    // 600px of lead-in: far enough that the poster is painted before the section arrives,
    // near enough that a visitor who never scrolls past the fold never pays for it.
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => { if (e.isIntersecting) { hydrate(e.target); io.unobserve(e.target); } });
    }, { rootMargin: "600px 0px" });
    vids.forEach((v) => io.observe(v));
  }
  const sweep = () => vids.forEach(hydrate);
  const schedule = () => {
    if ("requestIdleCallback" in window) requestIdleCallback(sweep, { timeout: 4000 });
    else setTimeout(sweep, 3000);
  };
  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule);
}

/* ---------- how-to step videos: muted autoplay only while in view (perf) ---------- */
function initStepVideos() {
  // The class also styles a static <img> in that slot — /ohyes-tablets uses one, because the
  // resin how-to clips would misrepresent a capsule. Filter to real media elements so an <img>
  // does not blow up on .play()/.pause() (it threw "v.pause is not a function" into the
  // client-error beacon on every scroll past that section).
  const vids = Array.from(document.querySelectorAll(".step-card__vid"))
    .filter((v) => typeof v.play === "function" && typeof v.pause === "function");
  if (!vids.length) return;
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      const v = e.target;
      if (e.isIntersecting) {
        if (v.preload !== "auto") v.preload = "auto";
        v.play().catch(() => {});
      } else {
        v.pause();
      }
    });
  }, { threshold: 0.25 });
  vids.forEach((v) => io.observe(v));
}

/* ---------- stable per-visitor session id (links partial leads to the final order) ---------- */
function getSessionId() {
  // Embedded order modal: reuse the PARENT landing page's session id (passed in the
  // iframe URL as ?embed=1&psid=...) so the whole journey (land -> open checkout ->
  // order) is ONE session. This gives exact per-page conversion and no double-count.
  try {
    if (window.__nhPsid) return window.__nhPsid;
    const qp = new URLSearchParams(location.search);
    if (qp.get("embed") === "1" && qp.get("psid")) { window.__nhPsid = qp.get("psid"); return window.__nhPsid; }
  } catch (e) { /* ignore */ }
  let id = null;
  try {
    id = localStorage.getItem("nh_sid");
    if (!id) {
      id = "nh_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      localStorage.setItem("nh_sid", id);
    }
  } catch {
    id = id || "nh_" + Date.now().toString(36);
  }
  return id;
}

/* ---------- WhatsApp links from CONFIG ---------- */
function buildWhatsAppLinks() {
  const href = `https://wa.me/${CONFIG.whatsappNumber}?text=${encodeURIComponent(CONFIG.whatsappText)}`;
  ["waFab", "waPopCta"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.href = href;
  });
}

/* ---------- smooth scroll for in-page links ---------- */
function initSmoothScroll() {
  document.querySelectorAll('a[href^="#"]').forEach((a) => {
    a.addEventListener("click", (e) => {
      const id = a.getAttribute("href");
      if (id.length < 2) return;
      const target = document.querySelector(id);
      if (!target) return;
      e.preventDefault();
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    });
  });
}

/* ---------- sticky nav shadow via sentinel (no scroll listener) ---------- */
function initStickyNav() {
  const nav = document.getElementById("nav");
  const sentinel = document.createElement("div");
  sentinel.style.cssText = "position:absolute;top:0;height:1px;width:1px;";
  document.body.prepend(sentinel);
  new IntersectionObserver(
    ([entry]) => nav.classList.toggle("is-stuck", !entry.isIntersecting),
    { threshold: 0 }
  ).observe(sentinel);
}

/* ---------- interactive Himalayan hero scene ---------- */
function initHeroScene() {
  const scene = document.getElementById("heroScene");
  const dust = document.getElementById("sceneDust");
  if (!scene || !dust) return;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // pointer parallax. Writes compositor-only transform vars directly (cheap, no
  // layout, no React-style re-render), so it stays smooth without an rAF gate.
  if (!reduce) {
    scene.addEventListener("pointermove", (e) => {
      const r = scene.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width - 0.5;
      const y = (e.clientY - r.top) / r.height - 0.5;
      scene.style.setProperty("--tx", (x * 26).toFixed(1) + "px");
      scene.style.setProperty("--ty", (y * -16).toFixed(1) + "px");
      scene.style.setProperty("--mtx", (x * -12).toFixed(1) + "px");
    });
    scene.addEventListener("pointerleave", () => {
      scene.style.setProperty("--tx", "0px");
      scene.style.setProperty("--ty", "0px");
      scene.style.setProperty("--mtx", "0px");
    });
  }

  // gold-dust emitter, only while the scene is charged
  let emitter = null;
  const spawnDust = () => {
    const p = document.createElement("i");
    const left = 40 + Math.random() * 20;          // erupt from the jar mouth
    const dx = (Math.random() * 2 - 1) * 46;
    const dur = (1.6 + Math.random() * 1.4).toFixed(2);
    const sz = (2 + Math.random() * 4).toFixed(1);
    p.style.cssText = `left:${left}%;--dx:${dx}px;--dur:${dur}s;--sz:${sz}px`;
    dust.appendChild(p);
    setTimeout(() => p.remove(), 3200);
  };

  const activate = () => {
    if (reduce) return;
    scene.classList.add("is-active");
    if (!emitter) emitter = setInterval(spawnDust, 110);
  };
  const deactivate = () => {
    scene.classList.remove("is-active");
    clearInterval(emitter); emitter = null;
  };

  scene.addEventListener("pointerenter", activate);
  scene.addEventListener("pointerleave", deactivate);
  // touch devices: charge on tap, settle after a few seconds
  scene.addEventListener("touchstart", () => {
    activate();
    clearTimeout(scene._settle);
    scene._settle = setTimeout(deactivate, 3500);
  }, { passive: true });
}

/* ---------- scroll-reveal ---------- */
function initReveal() {
  const els = document.querySelectorAll(".reveal");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    els.forEach((el) => el.classList.add("is-in"));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => entries.forEach((en) => {
      if (en.isIntersecting) { en.target.classList.add("is-in"); io.unobserve(en.target); }
    }),
    { threshold: 0.14 }
  );
  els.forEach((el) => io.observe(el));
}

/* ---------- populate state dropdown ---------- */
function initStateOptions() {
  const states = [
    "Andhra Pradesh","Arunachal Pradesh","Assam","Bihar","Chhattisgarh","Goa","Gujarat",
    "Haryana","Himachal Pradesh","Jharkhand","Karnataka","Kerala","Madhya Pradesh","Maharashtra",
    "Manipur","Meghalaya","Mizoram","Nagaland","Odisha","Punjab","Rajasthan","Sikkim","Tamil Nadu",
    "Telangana","Tripura","Uttar Pradesh","Uttarakhand","West Bengal","Delhi","Jammu & Kashmir",
    "Ladakh","Puducherry","Chandigarh","Andaman & Nicobar Islands","Dadra & Nagar Haveli and Daman & Diu","Lakshadweep"
  ];
  const sel = document.getElementById("state");
  /* Lead-capture pages (/titanik-horse-gold) collect a name and a number only — no address, so
     no #state select. Unguarded, the appendChild below threw and took down EVERY init after this
     one in the DOMContentLoaded chain, including initVisitTracking: the page looked completely
     fine while recording no visits, minting no nh_sid, and therefore getting its leads rejected
     by /api/lead. The chain is fault-isolated now too, but the guard belongs here. */
  if (!sel) return;
  states.forEach((s) => {
    const o = document.createElement("option");
    o.value = s; o.textContent = s;
    sel.appendChild(o);
  });
}

/* ==========================================================================
   LOCATION AUTO-FILL — OPTIONAL fallback on the address step: only when the
   customer taps the button do we ask for GPS and reverse-geocode it (via
   /api/reverse-geocode). Never auto-requested — the surprise permission popup
   was a measured drop-off cause on mobile. Pincode lookup is the primary
   auto-fill path (initPincodeAutofill). Fields are filled only when empty,
   so typed values are never overwritten.
   ========================================================================== */
function initLocate() {
  const form = document.getElementById("orderForm");
  if (!form) return;
  const btn = document.getElementById("useLocation");
  const label = document.getElementById("useLocationLabel");
  const hint = document.getElementById("locateHint");
  if (!btn) return;
  const idleLabel = label.textContent;

  const setHint = (msg, err) => { if (hint) { hint.innerHTML = msg; hint.classList.toggle("is-error", !!err); hint.classList.remove("is-verify"); } };
  const setEmpty = (name, val) => {
    if (!val) return;
    const el = form.querySelector(`[name="${name}"]`);
    if (el && !el.value.trim()) { el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); }
  };
  // GPS gave us a street/area, so split the combined "house no. & street" field into a
  // dedicated (empty) house-no. field + the auto-filled street. Only happens on the GPS
  // path; the typed path keeps the single clutter-free field. initOrderForm reads the
  // now-visible #houseNoField to know it must merge the two before submitting.
  const splitHouseAndStreet = () => {
    const hf = document.getElementById("houseNoField");
    if (hf) hf.hidden = false;
    const lbl = document.getElementById("addressLabel");
    if (lbl) lbl.textContent = "Street address";
    const addr = form.querySelector('[name="address"]');
    if (addr) addr.placeholder = "Street, area, locality";
  };

  // Big human-readable address preview, right under the "Delivery address" heading.
  // Composed LIVE from the form fields on every keystroke — typed or GPS-filled, it
  // doesn't matter — so the customer always sees the whole address read back and can
  // catch a wrong field before submitting. Hidden only while there's nothing to show yet.
  const previewCard = document.getElementById("addressPreview");
  const previewText = document.getElementById("addressPreviewText");
  const v = (n) => (form.querySelector(`[name="${n}"]`)?.value || "").trim();
  const composeAddress = () => {
    const parts = [v("houseNo"), v("address"), v("landmark"), v("city"), v("state")].filter(Boolean);
    let s = parts.join(", ");
    const pin = v("pincode");
    if (pin) s += (s ? " - " : "") + pin;
    return s;
  };
  const renderPreview = () => {
    if (!previewCard || !previewText) return;
    const hasContent = !!(v("pincode") || v("address") || v("city") || v("houseNo"));
    previewCard.hidden = !hasContent;
    if (hasContent) previewText.textContent = composeAddress() || "—";
  };
  if (previewCard) {
    form.addEventListener("input", renderPreview);
    form.addEventListener("change", renderPreview);
    renderPreview(); // correct initial state, e.g. if the browser autofilled a field
  }

  const fill = (lat, lon) => {
    btn.classList.add("is-busy"); label.textContent = "Finding your address…";
    fetch(`/api/reverse-geocode?lat=${lat}&lon=${lon}`)
      .then((r) => r.json())
      .then((d) => {
        btn.classList.remove("is-busy");
        if (!d || !d.ok) { label.textContent = idleLabel; setHint("Couldn't read your location — please type your address below.", true); return; }
        // Stash the raw auto-detected location as the PRIMARY address snapshot, captured
        // BEFORE the customer edits anything. It is sent with the order and stored apart
        // from the manual (final-form) address, so the merchant can cross-check the two.
        window.__nhGps = {
          address: d.display || d.address || "",
          pincode: d.pincode || "", city: d.city || "", state: d.state || "", landmark: d.landmark || "",
          lat: lat, lng: lon,
        };
        setEmpty("pincode", d.pincode);
        setEmpty("city", d.city);
        setEmpty("landmark", d.landmark); // nearby prominent landmark (Places); editable
        const sel = form.querySelector('select[name="state"]');
        if (sel && !sel.value) {
          const ns = (d.state || d.display || "").toLowerCase(); // Delhi etc. only appear in display
          const opt = Array.from(sel.options).find((o) => o.value && ns.includes(o.value.toLowerCase()));
          if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event("change", { bubbles: true })); }
        }
        const gotStreet = !!(d.address && d.address.trim());
        if (gotStreet) splitHouseAndStreet(); // reveal the house-no. field before filling the street
        setEmpty("address", d.address);
        btn.classList.add("is-done"); label.textContent = "✓ Address fetched";
        setHint("", false);
        renderPreview(); // the GPS-filled fields already have content, so this reveals + updates it
        // send them to the one thing GPS can't know — their house/flat no. (or the address line if no street came back)
        const focusEl = gotStreet ? form.querySelector('[name="houseNo"]') : form.querySelector('[name="address"]');
        if (focusEl) focusEl.focus();
      })
      .catch(() => { btn.classList.remove("is-busy"); label.textContent = idleLabel; setHint("Couldn't read your location — please type your address below.", true); });
  };

  const request = () => {
    if (btn.classList.contains("is-done")) return;
    if (!navigator.geolocation) { setHint("Location isn't supported here — please type your address.", true); return; }
    btn.classList.add("is-busy"); label.textContent = "Requesting location…";
    navigator.geolocation.getCurrentPosition(
      (pos) => fill(pos.coords.latitude.toFixed(6), pos.coords.longitude.toFixed(6)),
      (err) => {
        btn.classList.remove("is-busy"); label.textContent = idleLabel;
        setHint(err && err.code === 1 ? "Location access denied — no problem, just type your address below." : "Couldn't get your location — please type your address below.", true);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  };

  btn.addEventListener("click", request);
}

/* ==========================================================================
   PINCODE AUTO-FILL — the PRIMARY address helper. The moment a valid 6-digit
   pincode is typed we look it up (via /api/pincode → India Post) and fill
   city + state, so the customer never touches the 36-option state list.
   Hand-typed values are never overwritten; only empty or previously
   auto-filled fields update when the pincode is corrected. Lookup failures
   degrade silently — the fields simply stay editable.
   ========================================================================== */
function initPincodeAutofill() {
  const form = document.getElementById("orderForm");
  if (!form) return;
  const pin = form.querySelector('input[name="pincode"]');
  const city = form.querySelector('input[name="city"]');
  const state = form.querySelector('select[name="state"]');
  const status = document.getElementById("pincodeStatus");
  if (!pin || !city || !state) return;

  let ctrl = null;
  let lastPin = "";
  let programmatic = false; // guards the input/change listeners below during our own fills

  const setStatus = (msg, kind) => {
    if (!status) return;
    status.textContent = msg || "";
    status.classList.toggle("is-ok", kind === "ok");
    status.classList.toggle("is-warn", kind === "warn");
  };

  const setAuto = (el, val) => {
    if (!val) return;
    // fill if empty, or refresh our own earlier auto-fill (pincode was corrected)
    if (!el.value.trim() || el.dataset.autofilled === "1") {
      programmatic = true;
      el.value = val;
      el.dataset.autofilled = "1";
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      programmatic = false;
    }
  };

  // hand-editing city/state removes the auto flag so we never clobber it later
  [city, state].forEach((el) => {
    const unflag = () => { if (!programmatic) delete el.dataset.autofilled; };
    el.addEventListener("input", unflag);
    el.addEventListener("change", unflag);
  });

  // India Post spells some states differently than our dropdown ("&" vs "and" etc.)
  const matchState = (name) => {
    const norm = (s) => (s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z]/g, "");
    const n = norm(name);
    if (!n) return "";
    const opts = Array.from(state.options).filter((o) => o.value);
    const opt = opts.find((o) => norm(o.value) === n) ||
      opts.find((o) => n.includes(norm(o.value)) || norm(o.value).includes(n));
    return opt ? opt.value : "";
  };

  const lookup = (value) => {
    if (ctrl) ctrl.abort();
    ctrl = new AbortController();
    setStatus("Checking pincode…");
    fetch(`/api/pincode?pin=${value}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d) => {
        if (pin.value.replace(/\D/g, "") !== value) return; // stale response
        if (!d || !d.ok) {
          // India Post misses some valid pincodes. If we already know the location
          // (e.g. GPS/Google filled city + state), don't contradict it with a scary
          // warning — only nag when we have nothing else to go on.
          setStatus(city.value.trim() && state.value.trim() ? "" : "Couldn't verify this pincode — please check it once.",
            city.value.trim() && state.value.trim() ? "" : "warn");
          return;
        }
        setAuto(city, d.city);
        // Pincode is authoritative for the state — ALWAYS sync the dropdown to it (override any
        // stale/browser-autofilled value), else the payment gating reads the wrong state/zone.
        const sv = matchState(d.state);
        if (sv && state.value !== sv) {
          programmatic = true;
          state.value = sv;
          state.dataset.autofilled = "1";
          state.dispatchEvent(new Event("change", { bubbles: true }));
          programmatic = false;
        }
        const place = [d.district || d.city, d.state].filter(Boolean).join(", ");
        setStatus(`✓ ${place} — Cash on Delivery available`, "ok");
        // pincode done: hop straight to the address line (saves a tap on mobile)
        if (document.activeElement === pin) form.querySelector('input[name="address"]')?.focus();
      })
      .catch(() => { /* aborted or offline — keep quiet, fields stay editable */ setStatus(""); });
  };

  pin.addEventListener("input", () => {
    const v = pin.value.replace(/\D/g, "").slice(0, 6);
    if (v === lastPin) return;
    lastPin = v;
    if (/^\d{6}$/.test(v)) lookup(v);
    else setStatus("");
  });
}

/* ---------- contact step: email hidden behind an "add email" link ---------- */
function initEmailToggle() {
  const btn = document.getElementById("emailToggle");
  const wrap = document.getElementById("emailField");
  if (!btn || !wrap) return;
  btn.addEventListener("click", () => {
    wrap.hidden = false;
    btn.hidden = true;
    document.getElementById("email")?.focus();
  });
}

/* ==========================================================================
   MULTI-STEP ORDER FORM
   ========================================================================== */
// Strip emojis / pictographs (and flag pairs, keycaps, ZWJ, variation selectors) from a
// string. Used on the name + address fields — emojis there break the CRM, the courier label
// and the WhatsApp confirmation. Falls back to a code-point range for older engines that
// don't support the \p{Extended_Pictographic} property.
function stripEmoji(s) {
  s = String(s == null ? "" : s);
  try { return s.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{20E3}\u{200D}]/gu, ""); }
  catch (e) { return s.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{20E3}\u{200D}]/gu, ""); }
}
function initOrderForm() {
  const form = document.getElementById("orderForm");
  if (!form) return;

  const steps = Array.from(form.querySelectorAll(".step"));
  const dots = Array.from(document.querySelectorAll("[data-step-dot]"));
  const fill = document.getElementById("stepsFill");
  const total = steps.length;
  let current = 1;
  let formTouched = false; // for abandonment popup

  const showStep = (n) => {
    current = Math.min(Math.max(n, 1), total);
    steps.forEach((s) => s.classList.toggle("is-active", Number(s.dataset.step) === current));
    dots.forEach((d) => {
      const i = Number(d.dataset.stepDot);
      d.classList.toggle("is-active", i === current);
      d.classList.toggle("is-done", i < current);
    });
    // progress 0..1 as scaleX so the gold line never overflows the frame (width% would)
    fill.style.transform = "scaleX(" + ((current - 1) / (total - 1)) + ")";
    if (current === total) { updateSummary(); setupPartialCheckout(); } // recheck advance vs the entered delivery address
    // bring the card into view on step change (mobile friendly)
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    form.closest(".order__card").scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
  };

  // ---- validation ----
  const validators = {
    fullName: (v) => v.trim().length >= 2 || "Please enter your full name.",
    phone: (v) => /^[6-9]\d{9}$/.test(v.trim()) || "Enter a valid 10-digit mobile number.",
    email: (v) => v.trim() === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) || "Enter a valid email address.",
    pincode: (v) => /^\d{6}$/.test(v.trim()) || "Enter a valid 6-digit pincode.",
    address: (v) => v.trim().length >= 6 || "Please enter your full address.",
    houseNo: (v) => v.trim().length >= 1 || "Please add your house / flat number.",
    city: (v) => v.trim().length >= 2 || "Please enter your city.",
    state: (v) => v.trim() !== "" || "Please select your state.",
  };

  const setError = (name, msg) => {
    const field = form.querySelector(`[name="${name}"]`)?.closest(".field");
    const errEl = form.querySelector(`[data-error-for="${name}"]`);
    if (field) field.classList.toggle("has-error", !!msg);
    if (errEl) errEl.textContent = msg || "";
  };

  const validateField = (el) => {
    const fn = validators[el.name];
    if (!fn) return true;
    const res = fn(el.value);
    setError(el.name, res === true ? "" : res);
    return res === true;
  };

  const validateStep = (n) => {
    const step = steps[n - 1];
    const fields = Array.from(step.querySelectorAll("input[name], select[name]"))
      .filter((el) => validators[el.name])
      // skip fields inside a hidden wrapper (collapsed email field, house-no. field
      // when GPS wasn't used) — they aren't part of the flow the customer sees
      .filter((el) => !el.closest(".field")?.hasAttribute("hidden"));
    let ok = true; let firstBad = null;
    fields.forEach((el) => {
      if (!validateField(el) && !firstBad) { firstBad = el; ok = false; }
      else if (!validateField(el)) ok = false;
    });
    if (firstBad) firstBad.focus();
    return ok;
  };

  // live error clear + numeric masking + emoji blocking (name / address fields)
  const EMOJI_FIELDS = ["fullName", "address", "houseNo", "landmark", "city", "email"];
  form.addEventListener("input", (e) => {
    const el = e.target;
    formTouched = true;
    if (el.name === "phone" || el.name === "pincode") {
      el.value = el.value.replace(/\D/g, "").slice(0, el.name === "phone" ? 10 : 6);
    } else if (EMOJI_FIELDS.indexOf(el.name) >= 0) {
      const cleaned = stripEmoji(el.value);
      if (cleaned !== el.value) {
        const pos = Math.max(0, (el.selectionStart || el.value.length) - (el.value.length - cleaned.length));
        el.value = cleaned;
        try { el.setSelectionRange(pos, pos); } catch (err) { /* non-text inputs */ }
      }
    }
    if (el.closest(".field")?.classList.contains("has-error")) validateField(el);
  });

  // navigation buttons
  form.querySelectorAll("[data-next]").forEach((btn) =>
    btn.addEventListener("click", () => { if (validateStep(current)) showStep(current + 1); })
  );
  form.querySelectorAll("[data-back]").forEach((btn) =>
    btn.addEventListener("click", () => showStep(current - 1))
  );

  // Enter should advance to the next step, not submit the form. Without this, pressing
  // Enter on an earlier step (e.g. right after picking a pack) can trigger the browser's
  // native implicit form submission on desktop -> the order gets "placed" with whatever
  // (mostly empty) data exists at that point, since validateStep() on an early step has
  // no required fields to fail. Only the final step is allowed to submit on Enter.
  form.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    if ((e.target.tagName || "").toLowerCase() === "textarea") return;
    if (current < total) {
      e.preventDefault();
      const nextBtn = steps[current - 1].querySelector("[data-next]");
      if (nextBtn) nextBtn.click();
    }
  });

  // pack / payment changes update summary
  form.addEventListener("change", (e) => {
    if (["pack", "payment"].includes(e.target.name)) updateSummary();
    // switching COD <-> Online toggles the advance requirement + note (₹99 page OR partial state)
    if (e.target.name === "payment" && (Number(window.NH_FORCE_ADVANCE) > 0 || NH_MODE === "partial" || NH_MODE === "prepaid")) setupPartialCheckout();
  });

  function getPrice() {
    const pack = form.querySelector('input[name="pack"]:checked');
    const base = pack ? Number(pack.dataset.price) : 0;   // product price (online / default)
    const online = form.querySelector('input[name="payment"]:checked')?.value === "online";
    const codFee = online ? 0 : (CONFIG.codFee != null ? CONFIG.codFee : 50);   // COD delivery charge
    return { base, codFee, total: base + codFee };
  }

  function updateSummary() {
    const pack = form.querySelector('input[name="pack"]:checked');
    const { base, codFee, total } = getPrice();
    const set = (k, v) => { const el = form.querySelector(`[data-sum="${k}"]`); if (el) el.textContent = v; };
    set("pack", pack ? CONFIG.packLabels[pack.value] : "-");
    set("subtotal", INR(base));
    set("total", INR(total));
    const summary = document.getElementById("summary");
    // Clean, no-shock breakdown. COD isn't "₹499 out of nowhere" — it's the SAME ₹base product
    // price (what the ad/pack card shows) + a clearly-labelled ₹150 delivery, all paid on delivery.
    // We reuse the existing Shipping row as the delivery line (theme-safe native styling) instead
    // of adding a contradictory second row alongside "Shipping FREE".
    const legacy = summary.querySelector('[data-sum-row="codfee"]'); if (legacy) legacy.remove(); // drop old render
    const shipEl = summary.querySelector('[data-sum="shipping"]');
    const shipRow = shipEl ? shipEl.closest(".summary__row") : null;
    const shipLabel = shipRow ? shipRow.querySelector("span:first-child") : null;
    if (codFee > 0) {
      if (shipLabel) shipLabel.textContent = "Delivery (Cash on Delivery)";
      if (shipEl) { shipEl.textContent = "+" + INR(codFee); shipEl.classList.remove("free"); }
    } else {
      if (shipLabel) shipLabel.textContent = "Shipping";
      if (shipEl) { shipEl.textContent = "FREE"; shipEl.classList.add("free"); }
    }
    // total-row label: spell out the maths for COD so the number is never a surprise
    const totalRow = summary.querySelector(".summary__row--total");
    const totalLabel = totalRow ? totalRow.querySelector("span:first-child") : null;
    if (totalLabel) totalLabel.innerHTML = codFee > 0
      ? "Total <small style=\"font-weight:400;opacity:.7\">(" + INR(base) + " + " + INR(codFee) + " delivery)</small>"
      : "Total <small style=\"font-weight:400;opacity:.7\">(FREE delivery)</small>";
    // Friendly nudge that reframes the ₹150 COD charge as a saving: "pay online, save ₹150 + free
    // delivery" (also pushes prepaid, which delivers far better). Self-contained green badge, so
    // it reads on both the light and dark landing pages.
    let nudge = summary.querySelector('[data-sum-nudge]');
    if (!nudge) {
      nudge = document.createElement("div");
      nudge.dataset.sumNudge = "1";
      nudge.style.cssText = "margin-top:12px;font-size:.82rem;font-weight:700;text-align:center;padding:9px 12px;border-radius:10px;color:#0f7a37;background:rgba(15,122,55,.10);line-height:1.4";
      summary.appendChild(nudge);
    }
    nudge.innerHTML = codFee > 0
      ? "💡 Online payment karein aur <u>" + INR(codFee) + " bachayein</u> — delivery bhi FREE!"
      : "🎉 Aapne " + INR(CONFIG.codFee != null ? CONFIG.codFee : 150) + " bachaye — FREE delivery! Badhiya choice.";
  }

  // ---- tier-based partial-COD (advance online + balance COD) --------------------------------
  // Decided by the DELIVERY address the customer enters (that's where the parcel ships, so
  // that's the real RTO risk) — re-checked whenever they reach the Payment step. Highest-RTO
  // areas (T3/T4 towns & rural) must pay a ₹advance online; the balance is COD. The customer
  // never sees a "tier" — only a warm, location-framed note. Advance is REQUIRED there (no COD
  // fallback) — that's the whole point of cutting RTO. If the address is a metro/large city the
  // UI reverts to the normal COD/online radios.
  let NH_ADVANCE = 0, NH_CITY = "", NH_MODE = "cod";
  const step4 = form.querySelector('.step[data-step="4"]');
  function ensurePartialCss() {
    if (document.getElementById("nhPartialCss")) return;
    const st = document.createElement("style");
    st.id = "nhPartialCss";
    st.textContent =
      ".partial-note{background:#fff;border:1px solid #e7dcc0;border-left:4px solid #e7c56b;border-radius:12px;padding:14px 16px;margin:0 0 14px;box-shadow:0 2px 10px rgba(0,0,0,.05)}" +
      ".partial-note .pn-head{font-weight:800;font-size:.98rem;color:#1a1a1a;margin:0 0 6px}" +
      ".partial-note .pn-body{font-size:.86rem;line-height:1.6;color:#4a4a4a;margin:0 0 10px}" +
      ".partial-note .pn-body b{color:#1a1a1a}" +
      ".partial-note .pn-split{display:flex;gap:10px}" +
      ".partial-note .pn-split span{flex:1;background:#faf6ea;border:1px solid #efe3c4;border-radius:9px;padding:8px 11px;font-size:.68rem;color:#8a7638;display:flex;flex-direction:column;gap:3px;text-transform:uppercase;letter-spacing:.04em;font-weight:700}" +
      ".partial-note .pn-split b{font-size:1.15rem;color:#1a1a1a;letter-spacing:0}";
    document.head.appendChild(st);
  }
  // Ask the server whether THIS delivery address needs an advance, then apply/revert the UI.
  async function setupPartialCheckout() {
    if (!step4) return;
    const val = (n) => (form.querySelector('[name="' + n + '"]')?.value || "").trim();
    // ₹99-partial landing page (window.NH_FORCE_ADVANCE set): the COD option requires a small
    // online advance; the balance is COD. Pay Online (full) is unchanged. No geo-tier lookup.
    if (Number(window.NH_FORCE_ADVANCE) > 0) {
      const online = form.querySelector('input[name="payment"]:checked')?.value === "online";
      NH_ADVANCE = online ? 0 : Math.round(Number(window.NH_FORCE_ADVANCE));
      NH_CITY = val("city");
      window.__nhAdvance = NH_ADVANCE;
      applyPartialUI();
      return;
    }
    const city = val("city"), state = val("state"), pin = val("pincode");
    let advance = 0, cityLabel = city, mode = "cod";
    try {
      const qs = (city || state) ? ("?city=" + encodeURIComponent(city) + "&state=" + encodeURIComponent(state) + "&pincode=" + encodeURIComponent(pin)) : "";
      const r = await fetch("/api/geo-tier" + qs);
      if (r.ok) { const g = await r.json(); advance = Math.round(Number(g.advance) || 0); mode = String(g.mode || "cod"); cityLabel = String(g.city || city || "").replace(/[<>&]/g, "").slice(0, 40); }
    } catch (e) { return; }
    NH_CITY = cityLabel; NH_MODE = mode;
    if (mode === "partial") {
      // partial state: full online -> no advance; COD -> ₹99 token (balance on delivery)
      const online = form.querySelector('input[name="payment"]:checked')?.value === "online";
      NH_ADVANCE = online ? 0 : advance;
    } else {
      NH_ADVANCE = mode === "prepaid" ? 0 : advance;
    }
    window.__nhAdvance = NH_ADVANCE; // let the sticky-CTA closure show the right label too
    applyPartialUI();
  }
  // Decorate the payment options per zone: a "Recommended · FREE" badge on Pay Online, and a
  // "barsaat ₹99 token" chip on COD. Originals are cached so a mode flip restores them cleanly.
  function decoratePayOptions(kind) {
    if (!step4) return;
    const cod = (CONFIG.codFee != null ? CONFIG.codFee : 50);
    // top trust banner: in prepaid-only areas COD is off, so drop "Cash on Delivery available"
    // and keep just "FREE delivery across India". (SVG icon is preserved.)
    const banner = document.querySelector(".step__note--top");
    if (banner) {
      if (banner.dataset.icon == null) { const svg = banner.querySelector("svg"); banner.dataset.icon = svg ? svg.outerHTML : ""; }
      const bt = (kind === "prepaid") ? "FREE delivery across India" : "Cash on Delivery available · FREE delivery across India";
      banner.innerHTML = banner.dataset.icon + " " + bt;
    }
    const setTag = (val, html) => {
      const inp = step4.querySelector('.pay input[value="' + val + '"]');
      const tag = inp && inp.closest(".pay") && inp.closest(".pay").querySelector(".pay__tag");
      if (!tag) return;
      if (tag.dataset.orig == null) tag.dataset.orig = tag.innerHTML;
      tag.innerHTML = (html == null ? tag.dataset.orig : html);
    };
    const setRec = (val, on) => {
      const inp = step4.querySelector('.pay input[value="' + val + '"]');
      const title = inp && inp.closest(".pay") && inp.closest(".pay").querySelector(".pay__title");
      if (!title) return;
      let b = title.querySelector(".pay__rec");
      if (on && !b) {
        b = document.createElement("span");
        b.className = "pay__rec";
        b.textContent = "Recommended";
        b.style.cssText = "margin-left:6px;font-size:.64rem;font-weight:700;color:#2e7d32;background:rgba(90,170,110,.18);padding:2px 8px;border-radius:999px;vertical-align:middle;white-space:nowrap";
        title.appendChild(b);
      } else if (!on && b) { b.remove(); }
    };
    if (kind === "partial") {
      setTag("cod", "+&#8377;99 token &middot; barsaat");
      setTag("online", "FREE delivery &middot; fastest");
      setRec("online", true);
    } else if (kind === "prepaid") {
      setTag("online", "FREE delivery &middot; fastest");
      setRec("online", true);
    } else {
      setTag("cod", null); setTag("online", null); setRec("online", false);
    }
  }
  function applyPartialUI() {
    if (!step4) return;
    const forced = Number(window.NH_FORCE_ADVANCE) > 0;
    const pays = step4.querySelectorAll(".pay");
    if (!forced) decoratePayOptions(NH_MODE);
    if (NH_MODE === "prepaid" && !forced) {
      // prepaid-only area (highest-RTO state): hide COD, force full online payment
      ensurePartialCss();
      pays.forEach((el) => {
        const input = el.querySelector('input[name="payment"]');
        const isOnline = input && input.value === "online";
        el.style.display = isOnline ? "" : "none";
        if (isOnline && input) input.checked = true;
      });
      let box = document.getElementById("partialNote");
      if (!box) {
        box = document.createElement("div"); box.id = "partialNote"; box.className = "partial-note";
        const summary = document.getElementById("summary");
        if (summary && summary.parentNode) summary.parentNode.insertBefore(box, summary); else step4.appendChild(box);
      }
      const where = NH_CITY || "aapke area";
      box.innerHTML = '<div class="pn-head">🔒 ' + where + ' — online payment</div>' +
        '<p class="pn-body">Aapke area me abhi order sirf <b>online payment</b> se confirm hota hai (Cash on Delivery temporarily unavailable). Pay Online karke order pakka karein — <b>delivery FREE</b>. 🙏</p>';
      const lbl = document.querySelector("#placeOrder .btn__label"); if (lbl) lbl.textContent = "Pay Securely";
      return;
    }
    if (NH_ADVANCE > 0) {
      ensurePartialCss();
      // partial state & forced ₹99 page: keep BOTH options visible so the customer can pick full
      // online (better) or COD-with-₹99. (Legacy tier-only mode hid the radios.)
      const keepRadios = forced || NH_MODE === "partial";
      pays.forEach((el) => { el.style.display = keepRadios ? "" : "none"; });
      let box = document.getElementById("partialNote");
      if (!box) {
        box = document.createElement("div");
        box.id = "partialNote";
        box.className = "partial-note";
        const summary = document.getElementById("summary");
        if (summary && summary.parentNode) summary.parentNode.insertBefore(box, summary);
        else step4.appendChild(box);
      }
      renderPartialNote();
    } else {
      // metro / large city -> normal COD + online radios; clear any partial UI
      pays.forEach((el) => { el.style.display = ""; });
      const box = document.getElementById("partialNote"); if (box) box.remove();
      const lbl = document.querySelector("#placeOrder .btn__label"); if (lbl) lbl.textContent = "Place Order";
    }
  }
  function renderPartialNote() {
    if (!(NH_ADVANCE > 0)) return;
    const box = document.getElementById("partialNote");
    if (!box) return;
    const total = getPrice().total;
    const balance = Math.max(0, total - NH_ADVANCE);
    // ₹99-partial page: friendly "confirm your COD order with a small token" copy.
    if (Number(window.NH_FORCE_ADVANCE) > 0) {
      box.innerHTML =
        '<div class="pn-head">🔒 Confirm your Cash-on-Delivery order</div>' +
        '<p class="pn-body">Pay a small <b>₹' + NH_ADVANCE + ' token online now</b> to confirm your order — ' +
        'the balance <b>₹' + balance + '</b> you pay in cash when the parcel arrives. This ₹' + NH_ADVANCE +
        ' is part of your ₹' + total + ' total, <b>not an extra charge</b>. It just secures your order for faster, guaranteed delivery. 🙏</p>' +
        '<div class="pn-split"><span>Pay now online <b>₹' + NH_ADVANCE + '</b></span><span>On delivery <b>₹' + balance + '</b></span></div>';
      const lbl = document.querySelector("#placeOrder .btn__label");
      if (lbl) lbl.textContent = "Pay ₹" + NH_ADVANCE + " & confirm order";
      return;
    }
    const where = NH_CITY || "aapke area";
    const cod = (CONFIG.codFee != null ? CONFIG.codFee : 50);
    box.innerHTML =
      '<div class="pn-head">🌧️ Barsaat ke season me aasan delivery</div>' +
      '<p class="pn-body">Barish ki wajah se ' + where + ' me delivery thodi affect ho rahi hai. Aasan aur ' +
      'guaranteed delivery ke liye COD par sirf <b>₹' + NH_ADVANCE + ' ka token</b> abhi online de dijiye — ' +
      'baaki <b>₹' + balance + '</b> parcel milne par cash. Ye ₹' + NH_ADVANCE + ' aapke ₹' + total +
      ' total ka hi hissa hai, koi extra charge nahi. 🙏</p>' +
      '<div class="pn-split"><span>Abhi online <b>₹' + NH_ADVANCE + '</b></span>' +
      '<span>Delivery par <b>₹' + balance + '</b></span></div>' +
      '<p style="margin:10px 0 0;font-size:.82rem;font-weight:600;color:#2e7d32">💚 Ya poora <b>₹' + total +
      '</b> online pay karke <b>₹' + cod + ' bachao + delivery FREE</b> — sabse aasan aur fastest delivery.</p>' +
      '<p style="margin:8px 0 0;font-size:.72rem;color:#6b7280">🔒 ₹' + NH_ADVANCE + ' secure &amp; refundable · Razorpay (UPI/card/net-banking)</p>';
    const lbl = document.querySelector("#placeOrder .btn__label");
    if (lbl) lbl.textContent = "₹" + NH_ADVANCE + " de kar order pakka karein";
  }
  form.addEventListener("change", renderPartialNote); // pack change -> recompute balance (no-op if not partial)

  // ---- submit ----
  let orderInFlight = false;   // one tap = one order (see below)
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateStep(current)) return;
    /* A second tap while the first POST is still travelling used to place a SECOND order —
       same phone, same pack, same amount, seconds apart. Common on mobile (double-tap, or an
       impatient press when the network is slow). Latch here so the extra taps do nothing; the
       server also refuses same-order duplicates within 10 minutes, in case the page reloads
       between them. */
    if (orderInFlight) return;
    orderInFlight = true;

    // an order is being placed -> stop the abandoned-cart partial posts (incl. the
    // pagehide beacon that fires on the redirect), so no stray "partial" row appears.
    window.__nhOrderPlaced = true;

    const btn = document.getElementById("placeOrder");
    btn.classList.add("is-loading");
    btn.disabled = true;
    // every path that puts the button back to "ready" must also unlatch it, or a customer whose
    // payment failed could never retry
    const releaseOrder = () => { orderInFlight = false; btn.disabled = false; btn.classList.remove("is-loading"); };

    const data = Object.fromEntries(new FormData(form).entries());
    // GPS split flow: fold the separate house-no. field back into a single `address`
    // string (the backend / CRM expect one address line). Only when the split is active.
    const hf = document.getElementById("houseNoField");
    if (hf && !hf.hidden && data.houseNo && data.houseNo.trim()) {
      data.address = [data.houseNo.trim(), (data.address || "").trim()].filter(Boolean).join(", ");
    }
    delete data.houseNo;
    const { total } = getPrice();
    const gps = window.__nhGps || {};
    const payload = {
      ...data,
      sessionId: getSessionId(),
      amount: total,
      status: "completed",
      product: "Shilajit Resin AshwaGold",
      page: nhEffectivePage(), // attribute this order to its landing page (e.g. /light, or the parent of the embedded /order modal)
      ts: new Date().toISOString(),
      // PRIMARY (device-GPS) address snapshot, kept separate from the typed/manual fields above
      gpsAddress: gps.address || "", gpsPincode: gps.pincode || "", gpsCity: gps.city || "",
      gpsState: gps.state || "", gpsLat: gps.lat || "", gpsLng: gps.lng || "",
    };

    const sessionId = getSessionId();
    // partial-COD (tier areas): pay the advance online now, balance COD. Overrides the (hidden)
    // COD radio. Re-verify against the FINAL delivery address here so a fast submit (before the
    // step-4 check resolved) or a last-minute address edit can't slip a T3/T4 order through as COD.
    await setupPartialCheckout();
    // prepaid-only state -> force full online payment (COD blocked); server also enforces this
    if (NH_MODE === "prepaid") { payload.payment = "online"; data.payment = "online"; }
    const isPartial = NH_ADVANCE > 0 && NH_MODE !== "prepaid";
    if (isPartial) { payload.payment = "partial"; payload.advance = NH_ADVANCE; data.payment = "partial"; }
    const isPrepaid = data.payment === "online";
    const partialBalance = isPartial ? Math.max(0, total - NH_ADVANCE) : 0;
    const firstName = encodeURIComponent((data.fullName || "friend").split(" ")[0]);

    // 1) save the order/lead locally first (COD -> completed, prepaid -> checkout)
    let orderId = null;
    try {
      const res = await fetch(CONFIG.orderEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("Request failed: " + res.status);
      const json = await res.json().catch(() => ({}));
      orderId = json.orderId || null;
    } catch (err) {
      // Never block the customer on a backend hiccup (e.g. static preview): log and continue.
      console.warn("[Nutriherbs] order POST failed:", err);
    }

    // 2a) Pure COD (T1 / normal) -> straight to the COD thank-you page
    if (!isPrepaid && !isPartial) {
      fbStashPurchase("cod", data, total, orderId, null);
      (window.top || window).location.href = "/thank-you-cod?id=" + encodeURIComponent(orderId || "") + "&name=" + firstName + nhThankYouParams();
      return;
    }

    // 2b) Prepaid (full) OR Partial (advance token) -> Razorpay. For partial we charge only the
    // advance now; the balance is COD. No COD fallback in partial areas — the advance is required.
    const payNow = isPartial ? NH_ADVANCE : total;
    try {
      const ro = await fetch("/api/razorpay/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: payNow, sessionId, orderId, fullName: data.fullName, phone: data.phone, email: data.email, pack: data.pack, mode: isPartial ? "partial" : "full", total, advance: isPartial ? NH_ADVANCE : 0 }),
      });
      const rj = await ro.json().catch(() => ({}));
      if (!ro.ok || !rj.orderId) throw new Error(rj.error || "could not start payment");

      await ensureRazorpay();
      // Recover an abandoned online payment as COD (Blinkit/Zepto style): if the customer opens
      // Razorpay but closes it (or payment fails) WITHOUT paying, we DON'T lose the order and we
      // DON'T ask — the order is placed as Cash on Delivery automatically, they see the success
      // page, and the WhatsApp confirmation goes out. If they reply "No" on WhatsApp the confirm
      // flow cancels it (never dispatched). Only for FULL online orders; the /secure ₹99 partial
      // flow still requires the advance (no COD fallback there). Guarded so it runs once.
      let codFallbackDone = false;
      function fallbackToCod() {
        if (codFallbackDone) return; codFallbackDone = true;
        // keepalive so the server flip + WhatsApp still fire even as we navigate away instantly
        try {
          fetch("/api/order/fallback-cod", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId, sessionId }), keepalive: true });
        } catch (e) { /* best-effort; the redirect still shows success */ }
        fbStashPurchase("cod", data, total, orderId, null);
        (window.top || window).location.href = "/thank-you-cod?id=" + encodeURIComponent(orderId || "") + "&name=" + firstName + nhThankYouParams();
      }
      const rzp = new Razorpay({
        key: rj.keyId,
        order_id: rj.orderId,
        amount: rj.amount,
        currency: rj.currency || "INR",
        name: "Nutriherbs",
        description: isPartial ? ("Advance ₹" + NH_ADVANCE + " · ₹" + partialBalance + " on delivery") : "Shilajit Resin AshwaGold",
        prefill: { name: data.fullName || "", contact: data.phone || "", email: data.email || "" },
        theme: { color: "#e7c56b" },
        handler: async function (resp) {
          try {
            const vr = await fetch("/api/razorpay/verify", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...resp, sessionId, orderId }),
            });
            const vj = await vr.json().catch(() => ({}));
            if (vj.ok) {
              if (isPartial) {
                fbStashPurchase("cod", data, total, orderId, resp.razorpay_payment_id);
                (window.top || window).location.href = "/thank-you-cod?id=" + encodeURIComponent(orderId || "") +
                  "&name=" + firstName + "&paid=" + NH_ADVANCE + "&balance=" + partialBalance + nhThankYouParams();
              } else {
                fbStashPurchase("prepaid", data, total, orderId, resp.razorpay_payment_id);
                (window.top || window).location.href = "/thank-you-prepaid?id=" + encodeURIComponent(orderId || "") +
                  "&pid=" + encodeURIComponent(resp.razorpay_payment_id || "") + "&name=" + firstName + nhThankYouParams();
              }
            } else {
              alert("Payment verify nahi ho paya. Agar paise kat gaye hain to humse WhatsApp par contact karein.");
              releaseOrder();
            }
          } catch (e) {
            alert("Payment verify karte waqt error aaya. Humse WhatsApp par contact karein.");
            releaseOrder();
          }
        },
        modal: { ondismiss: function () { if (isPartial) { releaseOrder(); } else { fallbackToCod(); } } },
      });
      rzp.on("payment.failed", function () { if (isPartial) { releaseOrder(); } else { fallbackToCod(); } });
      // iOS Safari: position:fixed inside an IFRAME behaves like absolute — the Razorpay modal
      // anchors to the iframe DOCUMENT's top, not the visible viewport. If the form is scrolled,
      // the modal opens off-screen and the customer sees nothing happen (the silent iOS
      // payment-step drop). Scrolling the iframe document to top right before open() puts the
      // modal in view; harmless everywhere else since the modal overlays the whole form anyway.
      try { if (window !== window.top) window.scrollTo(0, 0); } catch (e) { /* best-effort */ }
      rzp.open();
    } catch (e) {
      alert((isPartial ? "Advance payment shuru nahi ho paya: " : "Online payment shuru nahi ho paya: ") + e.message + ". Thodi der baad dobara try karein ya WhatsApp par humse baat karein.");
      releaseOrder();
    }
  });

  function showSuccess(name, orderId) {
    steps.forEach((s) => s.classList.remove("is-active"));
    document.querySelector(".steps-bar").style.display = "none";
    fill.style.transform = "scaleX(1)";
    const success = document.getElementById("orderSuccess");
    success.hidden = false;
    document.getElementById("successName").textContent = (name || "friend").split(" ")[0];
    const id = orderId || "NH-" + Math.floor(100000 + Math.random() * 900000);
    document.getElementById("successId").textContent = "#" + id;
    abandonment.disarm(); // order completed, stop popups
  }

  // expose form state for the popup + lead tracking modules
  window.__nhForm = {
    get completed() { return !document.getElementById("orderSuccess").hidden; },
    get step() { return current; },
    snapshot() {
      const d = Object.fromEntries(new FormData(form).entries());
      return { ...d, amount: getPrice().total, step: current };
    },
  };
}

/* ==========================================================================
   LEAD TRACKING — capture partial / abandoned form data to the backend.
   Debounced POST while typing, plus a reliable beacon when the page is left.
   The server stores these as status="partial" and the abandoned-cart worker
   triggers an auto-WhatsApp if no purchase follows.
   ========================================================================== */
function initLeadTracking() {
  const form = document.getElementById("orderForm");
  if (!form) return;
  const sid = getSessionId();
  let timer = null;
  let lastBody = "";

  const collect = (status) => {
    const snap = window.__nhForm ? window.__nhForm.snapshot()
      : Object.fromEntries(new FormData(form).entries());
    return {
      sessionId: sid,
      status,
      product: "Shilajit Resin AshwaGold",
      page: nhEffectivePage(), // parent landing page when embedded (matches the order POST), not the bare /order iframe URL
      userAgent: navigator.userAgent,
      ...snap,
    };
  };

  const post = (status, useBeacon) => {
    if (status === "partial" && window.__nhOrderPlaced) return; // order placed -> no more partials
    const payload = collect(status);
    // don't record empty noise: need at least a name or phone for a partial lead
    if (status === "partial" && !(payload.fullName || payload.phone)) return;
    const body = JSON.stringify(payload);
    if (status === "partial") {
      if (body === lastBody) return; // nothing changed since last send
      lastBody = body;
    }
    try {
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon(CONFIG.leadEndpoint, new Blob([body], { type: "application/json" }));
      } else {
        fetch(CONFIG.leadEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body, keepalive: true,
        }).catch(() => {});
      }
    } catch { /* offline / no backend: ignore */ }
  };

  const debounced = () => { clearTimeout(timer); timer = setTimeout(() => post("partial"), 900); };
  form.addEventListener("input", debounced);
  form.addEventListener("change", debounced);
  form.querySelectorAll("[data-next], [data-back]").forEach((b) =>
    b.addEventListener("click", () => setTimeout(() => post("partial"), 60))
  );

  // capture the last state when the visitor leaves or backgrounds the tab
  window.addEventListener("pagehide", () => post("partial", true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") post("partial", true);
  });
}

/* ==========================================================================
   WHATSAPP CONSULTATION POPUP
   Shows once per session when EITHER:
     - the visitor scrolls past CONFIG.popupScrollPercent of the page, OR
     - exit intent: the cursor leaves toward the top of the window (desktop), OR
     - the tab is hidden / backgrounded (mobile "leaving" signal).
   Never shows once an order is completed.
   ========================================================================== */
const abandonment = { disarm: () => {} };

function initWhatsAppPopup() {
  const pop = document.getElementById("waPop");
  const close = document.getElementById("waPopClose");
  if (!pop) return;

  const SHOWN_KEY = "nh_wa_shown";
  let armed = true;
  const alreadyShown = () => { try { return sessionStorage.getItem(SHOWN_KEY) === "1"; } catch { return false; } };
  const markShown = () => { try { sessionStorage.setItem(SHOWN_KEY, "1"); } catch {} };

  // Don't cover the order form: if the order section is on screen (the customer is
  // choosing a pack / filling the form), suppress the consultation popup.
  const orderSection = document.getElementById("order");
  const orderInView = () => {
    if (!orderSection) return false;
    const r = orderSection.getBoundingClientRect();
    return r.top < window.innerHeight && r.bottom > 0;
  };

  const open = () => {
    if (!armed || alreadyShown()) return;
    if (window.__nhForm && window.__nhForm.completed) return;
    if (orderInView()) return; // customer is in the order flow — don't interrupt
    pop.classList.add("is-open");
    markShown();
    teardown();
  };
  const hide = () => pop.classList.remove("is-open");
  close.addEventListener("click", hide);

  // 1) scroll depth >= N% (works on desktop and mobile)
  const onScroll = () => {
    // never cover the order flow: if the popup is already open and the order
    // section comes into view, hide it; and never open over the order section.
    if (orderInView()) { hide(); return; }
    const sc = window.scrollY || document.documentElement.scrollTop || 0;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (max > 0 && (sc / max) * 100 >= CONFIG.popupScrollPercent) open();
  };
  window.addEventListener("scroll", onScroll, { passive: true });

  // 2) exit intent: cursor leaves the top edge of the viewport (desktop)
  const onMouseOut = (e) => { if (e.clientY <= 0 && !e.relatedTarget) open(); };
  document.addEventListener("mouseout", onMouseOut);

  // 3) tab hidden / app-switch — a "leaving" signal that also covers mobile
  const onVis = () => { if (document.visibilityState === "hidden") open(); };
  document.addEventListener("visibilitychange", onVis);

  function teardown() {
    window.removeEventListener("scroll", onScroll);
    document.removeEventListener("mouseout", onMouseOut);
    document.removeEventListener("visibilitychange", onVis);
  }

  abandonment.disarm = () => { armed = false; teardown(); hide(); };
}
