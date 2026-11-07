/* ==========================================================================================
   Titanik Horse Gold (/titanik-horse-gold) — lead form. Deliberately standalone.

   This page has NOTHING to do with Shiprocket: no Fastrr SDK, no checkout token, no
   cross-origin checkout iframe, no order webhook. It captures a name and a mobile number and
   nothing else — the team calls the customer back to confirm the pack and address, so asking
   for an address or a payment method here would only add friction.

   It does not reuse app.js's initOrderForm on purpose. That function drives the 4-step
   pack/contact/address/payment flow and posts a completed order to /api/order; both it and
   initFbPixel key off id="orderForm", so naming this form "leadForm" makes them early-return
   and leaves them untouched for the AshwaGold pages that still need them.

   Everything else on the page still comes from app.js — the hero carousel, reveals, sticky
   buy, and our own visit tracker. Only the form is ours.

   Submits to /api/lead, which needs just a sessionId and takes whatever other fields it is
   given, so there is no server change behind this.
   ========================================================================================== */
(function () {
  var form = document.getElementById("leadForm");
  if (!form) return;

  var steps = Array.from(form.querySelectorAll(".step[data-step]"));
  var dots = Array.from(document.querySelectorAll("[data-step-dot]"));
  var fill = document.getElementById("stepsFill");
  var done = document.getElementById("leadDone");
  var summary = document.getElementById("summary");
  var submitBtn = document.getElementById("placeLead");
  // the two real form steps (the success block is a .step too, so it is filtered out here)
  var flow = steps.filter(function (s) { return s.dataset.step === "1" || s.dataset.step === "2"; });

  function sid() {
    // the site tracker's own session id — without it the lead has no link to the visit that
    // produced it, and the order shows up with no source in the admin analytics.
    // MINT one when it is missing rather than posting "": a first-ever visit to a new origin
    // (this page is also served on vedroots.shop) has an empty localStorage, and an empty
    // sessionId used to be rejected by /api/lead — the lead vanished while the customer was
    // shown the thank-you screen. Same id format app.js uses, so the two agree.
    try {
      var id = localStorage.getItem("nh_sid");
      if (!id) {
        id = "nh_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        localStorage.setItem("nh_sid", id);
      }
      return id;
    } catch (e) { return "nh_" + Date.now().toString(36); }
  }
  function pack() {
    var api = window.NH_FB;                       // app.js owns the pack table; do not duplicate it
    return api && api.pack ? api.pack() : null;
  }
  /* What we POST as the chosen pack. pack() is null when app.js has not booted (a blocked/failed
     /js/app.js), and the old submit then sent pack:"" amount:0 — the lead reached the Skygain root
     panel with no product on it, so their panel filed it under the default offer and every order
     read as 1 bottle / 30 caps no matter which pack the customer had ticked. The radio itself is
     the truth and it is right here in the form, so fall back to it exactly as selectedPrice() does
     below. Only the pack table's extras (sku, name) are lost in that fallback. */
  function chosenPack() {
    var p = pack();
    if (p && p.value) return p;
    var r = form.querySelector('input[name="pack"]:checked');
    if (!r) return null;
    return { value: r.value, price: Number(r.getAttribute("data-price")) || 0 };
  }
  function money(n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); }

  function show(n) {
    flow.forEach(function (s) { s.classList.toggle("is-active", s.dataset.step === String(n)); });
    dots.forEach(function (d) { d.classList.toggle("is-active", Number(d.dataset.stepDot) <= n); });
    if (fill) fill.style.width = ((n - 1) / (flow.length - 1)) * 100 + "%";
  }

  function renderSummary() {
    var p = pack();
    if (!summary || !p) return;
    summary.innerHTML =
      '<div class="summary__row"><span>' + p.name + " &middot; " + (p.grams || "") + " capsules</span><b>" +
      money(p.price) + "</b></div>" +
      '<div class="summary__row"><span>Delivery</span><b>FREE</b></div>';
  }

  /* Which pixel events this page fires. The defaults are the Nutriherbs page's: AddToCart when the
     pack step is passed, Lead on submit. An alt domain overrides them through NH_ALT_EVENTS, which
     the server injects when it serves the page on that host — vedroots.shop fires its own pixel and
     wants exactly PageView + InitiateCheckout, so its next-step event is off and its submit event
     is InitiateCheckout. An empty name means "do not fire". */
  var EV = window.NH_ALT_EVENTS || {};
  var EV_NEXT = EV.next === undefined ? "AddToCart" : EV.next;
  var EV_SUBMIT = EV.submit === undefined ? "Lead" : EV.submit;

  // ---- step 1 -> 2 -------------------------------------------------------------------------
  form.addEventListener("click", function (e) {
    var next = e.target.closest("[data-next]");
    var back = e.target.closest("[data-back]");
    if (next) {
      var p = pack();
      if (EV_NEXT && p && window.NH_FB) window.NH_FB.track(EV_NEXT, window.NH_FB.contents(p));
      renderSummary();
      show(2);
      var ph = document.getElementById("phone");
      if (ph) ph.focus();
    } else if (back) {
      show(1);
    }
  });

  // ---- submit -----------------------------------------------------------------------------
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var phone = (document.getElementById("phone").value || "").replace(/\D/g, "");
    var name = (document.getElementById("fullName").value || "").trim();

    if (!/^[6-9]\d{9}$/.test(phone)) {
      alert("Please enter a valid 10-digit Indian mobile number.");
      document.getElementById("phone").focus();
      return;
    }
    if (name.length < 2) {
      alert("Please enter your name.");
      document.getElementById("fullName").focus();
      return;
    }

    var p = chosenPack() || {};
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Sending…"; }

    var body = JSON.stringify({
      sessionId: sid(),
      fullName: name,
      phone: phone,
      pack: p.value || "",
      amount: p.price || 0,
      product: "Titanik Horse Gold",
      page: location.pathname,
      step: 2,
    });

    /* Report to the pixel BEFORE the request — this is the moment the customer hands over their
       number and sees "Shukriya, aapka number mil gaya"; the success state does not navigate, so a
       phone-in-hand customer may close the tab the instant it appears. Event name is configurable:
       Lead on the Nutriherbs pages, InitiateCheckout on vedroots.shop. */
    if (EV_SUBMIT && window.NH_FB && p.sku) {
      window.NH_FB.enrich({ ph: "91" + phone, fn: name.split(" ")[0], ln: name.split(" ").slice(1).join(" ") });
      window.NH_FB.track(EV_SUBMIT, {
        content_name: p.name, content_ids: [p.sku], value: p.price, currency: "INR",
        lead_type: "titanik_callback",
      });
    }

    fetch("/api/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true })
      /* fetch does NOT reject on a 4xx/5xx, so the old .catch().then() showed the thank-you even
         when the server had thrown the lead away — the one failure mode nobody could see. Still
         never block the thank-you (the customer has already handed over their number), but make
         the failure land in the server log so it is countable. */
      .then(function (r) {
        if (r && !r.ok) {
          try {
            var e = JSON.stringify({ msg: "lead POST failed " + r.status, url: location.pathname });
            if (navigator.sendBeacon) navigator.sendBeacon("/api/client-error", e);
          } catch (_) {}
        }
      })
      .catch(function () { /* network-level failure; nothing more we can do from here */ })
      .then(function () {
        flow.forEach(function (s) { s.classList.remove("is-active"); });
        if (done) { done.hidden = false; done.classList.add("is-active"); }
        dots.forEach(function (d) { d.classList.add("is-active"); });
        if (fill) fill.style.width = "100%";
        if (done && done.scrollIntoView) done.scrollIntoView({ behavior: "smooth", block: "center" });
      });
  });

  show(1);

  /* ---- MOBILE: the sticky bottom bar IS the step CTA ---------------------------------------
     Below 900px light.css hides the in-form Continue/Submit and shows `.sticky-buy`; above it, the
     reverse. On the AshwaGold page app.js's initStickyBuy() completes that design by wiring the bar
     to #orderForm. It looks up #orderForm, so here it made the bar visible and then early-returned:
     the bar only scrolled to the form while the in-form buttons stayed hidden, leaving mobile with
     no working CTA. So do for #leadForm what it does for #orderForm.

     Same scroll math as app.js rather than an IntersectionObserver — the comment there records that
     IO callbacks proved unreliable for exactly this. Capture phase + stopPropagation so the generic
     [data-scroll] anchor handler never also runs and yanks the page back to the form.

     Clicking a display:none button is fine and is how the AshwaGold page already works: .click()
     dispatches the event regardless of visibility, and the form's own delegated listener handles it.
     ---------------------------------------------------------------------------------------- */
  /* ---- every CTA price follows the selected pack ----------------------------------------------
     The nav button, the final CTA and the sticky bar all shipped with a hardcoded ₹699 — the
     1-bottle price. Pick the 2- or 3-bottle pack and they still read ₹699 while the very button
     they label would place a ₹1298 / ₹1897 order. The pack CARDS keep their own prices: those
     describe the choice, not the pending action.
     Price comes from pack() — the same source renderSummary and the AddToCart event use, so the
     summary and the button can never quote different numbers — falling back to the radio's own
     data-price if app.js has not booted. Never blanks a CTA: a price-less "Order karein" is worse
     than a stale one. ------------------------------------------------------------------------- */
  function selectedPrice() {
    var p = pack();
    if (p && p.price) return Number(p.price);
    var r = form.querySelector('input[name="pack"]:checked');
    return r ? Number(r.getAttribute("data-price") || 0) : 0;
  }
  var navPrice = document.querySelector(".nav__cta-price");
  var finalCta = document.querySelector(".finalcta a.btn--gold");
  var barDefaultLabel = function () {
    var p = selectedPrice();
    return p ? "Order karein · " + money(p) : "";
  };

  var bar = document.getElementById("stickyBuy");
  var barBtn = bar && bar.querySelector(".sticky-buy__btn");
  var orderSection = document.getElementById("order");

  function syncCtaPrices() {
    var p = selectedPrice();
    if (!p) return;
    if (navPrice) navPrice.textContent = money(p);
    if (finalCta) finalCta.textContent = "Order karein — " + money(p);
    // the bar repaints itself through paint() below, which reads barDefaultLabel()
    if (barBtn && !document.body.classList.contains("nh-form-mode")) barBtn.textContent = barDefaultLabel();
  }
  form.addEventListener("change", syncCtaPrices);   // pack radios live inside the form
  syncCtaPrices();

  if (bar && barBtn && orderSection) {
    var formMode = false;

    var activeStep = function () { return form.querySelector(".step.is-active"); };
    var stepNo = function () { var s = activeStep(); return s ? String(s.dataset.step || "") : ""; };

    var paint = function () {
      var n = stepNo();
      // Step 1 keeps "Order karein" — that IS the button, so its wording should not shift under
      // the thumb; only its price follows the pack. Step 2 becomes the submit, matching the
      // in-form label used on desktop.
      barBtn.textContent = formMode && n === "2" ? "Order confirm karein" : barDefaultLabel();
      // once the lead is in, the bar has nothing left to do
      bar.classList.toggle("is-visible", n !== "done");
      document.body.classList.toggle("nh-form-mode", formMode && n !== "done");
    };

    var syncMode = function () {
      var r = orderSection.getBoundingClientRect();
      var barTop = window.innerHeight - 90;       // the bar's on-screen zone
      var m = r.top < barTop && r.bottom > barTop;
      if (m !== formMode) { formMode = m; paint(); }
    };

    window.addEventListener("click", function (e) {
      if (!formMode) return;                      // out of the form: let it scroll there as usual
      if (!(e.target && e.target.closest && e.target.closest("#stickyBuy"))) return;
      e.preventDefault();
      e.stopPropagation();
      var s = activeStep();
      var go = s && (s.querySelector("[data-next]") || s.querySelector('button[type="submit"]'));
      if (go) go.click();
      setTimeout(paint, 60);                      // reflect the step it just advanced to
    }, true);

    window.addEventListener("scroll", syncMode, { passive: true });
    window.addEventListener("resize", syncMode, { passive: true });
    syncMode();
    paint();
  }
})();
