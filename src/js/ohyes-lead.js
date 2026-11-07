/* ==========================================================================================
   Oh Yes (/ohyes-tablets) — lead form. Deliberately standalone.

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
    // produced it, and the order shows up with no source in the admin analytics
    try { return localStorage.getItem("nh_sid") || ""; } catch (e) { return ""; }
  }
  function pack() {
    var api = window.NH_FB;                       // app.js owns the pack table; do not duplicate it
    return api && api.pack ? api.pack() : null;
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

  // ---- step 1 -> 2 -------------------------------------------------------------------------
  form.addEventListener("click", function (e) {
    var next = e.target.closest("[data-next]");
    var back = e.target.closest("[data-back]");
    if (next) {
      var p = pack();
      if (p && window.NH_FB) window.NH_FB.track("AddToCart", window.NH_FB.contents(p));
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

    var p = pack() || {};
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Sending…"; }

    var body = JSON.stringify({
      sessionId: sid(),
      fullName: name,
      phone: phone,
      pack: p.value || "",
      amount: p.price || 0,
      product: "Oh Yes Capsules",
      page: location.pathname,
      step: 2,
    });

    // Report the lead to our pixel before the request — the success state does not navigate,
    // but a phone-in-hand customer may close the tab the moment they see it.
    if (window.NH_FB && p.sku) {
      window.NH_FB.enrich({ ph: "91" + phone, fn: name.split(" ")[0], ln: name.split(" ").slice(1).join(" ") });
      window.NH_FB.track("Lead", {
        content_name: p.name, content_ids: [p.sku], value: p.price, currency: "INR",
        lead_type: "ohyes_callback",
      });
    }

    fetch("/api/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true })
      .catch(function () { /* the lead is best-effort; never block the thank-you */ })
      .then(function () {
        flow.forEach(function (s) { s.classList.remove("is-active"); });
        if (done) { done.hidden = false; done.classList.add("is-active"); }
        dots.forEach(function (d) { d.classList.add("is-active"); });
        if (fill) fill.style.width = "100%";
        if (done && done.scrollIntoView) done.scrollIntoView({ behavior: "smooth", block: "center" });
      });
  });

  show(1);
})();
