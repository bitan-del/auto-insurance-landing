/* ==========================================================================================
   Razorpay Magic Checkout (1-click) launcher. Loaded ONLY on /ashwagold-magic (a clone of the
   white ad page). On a buy CTA: create a 1cc order on our backend, then open Razorpay Magic —
   Razorpay collects the address + payment method (COD / online) in its own modal. On completion
   we hit /api/razorpay/magic-complete (verifies prepaid, pulls the collected address) and the
   webhook is the server-side backstop. No embedded form, no Shopify.
   Requires Magic Checkout to be ACTIVATED on the Razorpay account (checkout.js is loaded by the
   server-side inject; window.NH_MAGIC carries {keyId, configured}).
   ========================================================================================== */
(function () {
  var CFG = window.NH_MAGIC || {};

  function selectedPack() {
    var r = document.querySelector('input[name="pack"]:checked');
    return r ? String(r.value).replace(/\D/g, "") : "10";
  }
  function sessionId() {
    try { return window.NH_SID || (window.localStorage && localStorage.getItem("nh_sid")) || ""; } catch (e) { return ""; }
  }

  var busy = false;
  async function startCheckout() {
    if (busy) return; busy = true;
    try {
      if (!CFG.configured) { busy = false; alert("Online payment is not set up yet."); return; }
      if (typeof window.Razorpay !== "function") { busy = false; alert("Checkout is still loading, please try again in a moment."); return; }
      var testMode = /[?&]test=1/.test(location.search);   // /ashwagold-magic?test=1 -> ₹1 test order
      var r = await fetch("/api/razorpay/magic-order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pack: selectedPack(), sessionId: sessionId(), test: testMode ? 1 : 0 }),
      });
      var d = await r.json();
      if (!d || !d.orderId) { busy = false; alert(d && d.error ? ("Checkout unavailable: " + d.error) : "Could not start checkout."); return; }

      var rzp = new window.Razorpay({
        key: d.keyId,
        order_id: d.orderId,
        amount: d.amount,
        currency: d.currency || "INR",
        one_click_checkout: true,          // <- Magic Checkout
        name: "Nutriherbs",
        description: "Shilajit Resin AshwaGold",
        theme: { color: "#e7c56b" },
        handler: function (resp) { finish(d.nhOrderId, resp); },
        modal: { ondismiss: function () { busy = false; } },
      });
      rzp.on("payment.failed", function () { busy = false; });
      rzp.open();
      busy = false;
    } catch (e) { busy = false; alert("Could not start checkout. Please try again."); }
  }

  async function finish(nhOrderId, resp) {
    resp = resp || {};
    try {
      var r = await fetch("/api/razorpay/magic-complete", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nhOrderId: nhOrderId,
          razorpay_order_id: resp.razorpay_order_id,
          razorpay_payment_id: resp.razorpay_payment_id,
          razorpay_signature: resp.razorpay_signature,
        }),
      });
      var d = await r.json();
      if (d && d.redirect) { location.href = d.redirect; return; }
    } catch (e) { /* webhook will still finalize server-side */ }
    // fallback: send them to the COD thank-you (order is captured server-side either way)
    location.href = "/thank-you-cod?id=" + encodeURIComponent(nhOrderId || "");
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
    if (!isBuyCta(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    startCheckout();
  }, true);
})();
