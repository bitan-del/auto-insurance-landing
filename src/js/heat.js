/* Heat map clicks — where on a page people tap.
   Deliberately separate from every page's own tracker (app.js, glutathione/main.js, the
   inline shilajit-resin scripts): one tiny file, included with `defer`, that records a tap
   as a position on the page and sends a batch every few seconds and on the way out.

   A tap is stored as x = fraction of the viewport width and y = fraction of the whole
   document height, plus the device class, so the admin can lay it over the same page drawn
   at a phone or desktop width. `el` is a short label for what was tapped (a button's text,
   a link, an input's name) so the list beside the map is exact even where the drawn page
   is a few pixels taller or shorter than the visitor's.

   The checkout FLOW is mapped too (29 Sep 2026). A tap inside the cart drawer or a checkout step
   is filed under that screen as a sub-page — "/Glutathione/@cart", "/Glutathione/@checkout-3",
   "/Glutathione/checkout/@step-2" — so each step gets its own map:
     panel screens (a drawer / modal over the page): x, y are fractions of the PANEL's box;
     page screens (steps that swap inside one page): x, y are page positions, as usual.
   In the admin preview (?nh_heatmap=1&nh_screen=…) this file opens that screen instead of
   recording, and tells the admin where the panel is, so the taps land on the step they were on.

   Never records inside the admin's heat map preview (?nh_heatmap=1) — that view blocks every
   request anyway, this just keeps it quiet. */
(function () {
  var q = function (sel, root) { try { return (root || document).querySelector(sel); } catch (e) { return null; } };
  var shown = function (el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 40 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  var activeStep = function (sel) { var a = q(sel); return a ? a.getAttribute("data-step") : ""; };
  /* The screens we know. `box` is the panel a tap must fall in; `name` names the screen right now;
     `open` puts the preview on that screen. A page can declare its own with data-heat-screen. */
  var SCREENS = [
    { box: ".co__panel", kind: "panel",                              // AshwaGold-layout checkout modal
      name: function () { return "checkout-" + (activeStep(".co__step.is-active[data-step]") || "1"); },
      open: function (n) {
        var co = window.agCheckout; if (!co || !co.open) return false;
        co.open("heatmap"); if (co.goTo) co.goTo(Number(n.split("-")[1]) || 1); return true;
      } },
    { box: ".cart-drawer__panel", kind: "panel", name: function () { return "cart"; },
      open: function () {
        if (typeof window.addToCart === "function") { try { window.addToCart(); } catch (e) {} }
        if (typeof window.openCart === "function") { window.openCart(); return true; }
        var b = q("#cartBtn"); if (b) { b.click(); return true; } return false;
      } },
    { box: ".co-step.is-active[data-step]", kind: "page", scope: "page",   // Glutathione checkout page
      name: function () { return "step-" + (activeStep(".co-step.is-active[data-step]") || "1"); },
      open: function (n) { var go = window.__nhCoGoTo; if (!go) return false; go(Number(n.split("-")[1]) || 1); return true; } },
    { box: "[data-heat-screen]", kind: "panel",
      name: function (el) { return el.getAttribute("data-heat-screen"); }, open: function () { return false; } }
  ];
  /* which screen a tap belongs to: a panel it fell inside, or a page-wide step screen */
  var screenOf = function (t) {
    for (var i = 0; i < SCREENS.length; i++) {
      var S = SCREENS[i];
      if (S.scope === "page") {          // only a checkout PAGE swaps steps in place; elsewhere the markup is a hidden modal
        var on = /\/checkout\/?$/i.test(location.pathname) ? q(S.box) : null;
        if (on) return { S: S, el: document.documentElement, name: S.name(on) };
        continue;
      }
      var el = t && t.closest ? t.closest(S.box) : null;
      if (el && shown(el)) { var nm = String(S.name(el) || "").replace(/[^a-z0-9-]/gi, "").slice(0, 30); if (nm) return { S: S, el: el, name: nm }; }
    }
    return null;
  };
  if (/[?&]nh_heatmap=1/.test(location.search)) {
    /* preview: open the requested screen and report its panel box to the admin */
    var want = (location.search.match(/[?&]nh_screen=([a-z0-9-]+)/i) || [])[1] || "";
    window.__nhHeat = {
      screen: want,
      box: function () {
        if (!want) return null;
        for (var i = 0; i < SCREENS.length; i++) {
          var S = SCREENS[i];
          if (S.scope === "page") continue;
          var el = q(S.box);
          if (el && shown(el) && String(S.name(el)) === want) { var r = el.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; }
        }
        return null;
      },
      open: function () {
        if (!want) return false;
        // the drawer / modal slide in; a preview needs them in place at once
        if (!q("#nh-heat-still")) {
          var st = document.createElement("style"); st.id = "nh-heat-still";
          st.textContent = "*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important}";
          (document.head || document.documentElement).appendChild(st);
        }
        var base = want.split("-")[0];
        for (var i = 0; i < SCREENS.length; i++) {
          var S = SCREENS[i];
          var nm0 = S.box === ".co__panel" ? "checkout" : S.box === ".cart-drawer__panel" ? "cart" : S.scope === "page" ? "step" : "";
          if (nm0 && nm0 === base) { try { return S.open(want); } catch (e) { return false; } }
        }
        return false;
      }
    };
    return;
  }
  try {
    if (!window.fetch && !navigator.sendBeacon) return;
    var sid = "";
    try { sid = localStorage.getItem("nh_sid") || ""; } catch (e) {}
    var page = (location.pathname.replace(/\/+$/, "") || "/");
    var buf = [], sent = 0, CAP = 80;          // a pageview never sends more than CAP taps
    var label = function (t) {
      var n = t, hop = 0;
      while (n && n.nodeType === 1 && hop < 5) {
        var tag = n.tagName;
        if (tag === "A" || tag === "BUTTON" || tag === "LABEL" || tag === "SUMMARY" || tag === "SELECT"
            || tag === "INPUT" || tag === "TEXTAREA" || n.getAttribute("role") === "button" || n.onclick) {
          var txt = (n.getAttribute("aria-label") || n.getAttribute("name") || n.getAttribute("placeholder")
            || n.innerText || n.value || "").replace(/\s+/g, " ").trim();
          return (tag.toLowerCase() + ": " + txt).slice(0, 70);
        }
        n = n.parentNode; hop++;
      }
      var s = t && t.nodeType === 1 ? (t.innerText || t.alt || "").replace(/\s+/g, " ").trim() : "";
      if (t && t.tagName === "IMG") return ("img: " + (t.alt || "")).slice(0, 70);
      return s ? ("text: " + s).slice(0, 70) : "";
    };
    /* A tap on something pinned to the screen (the sticky order bar, the WhatsApp bubble)
       happens at whatever point the visitor had scrolled to, so as a page position it would
       smear down the whole map. Those are flagged and listed on their own instead. */
    var pinned = function (t) {
      var n = t, hop = 0;
      while (n && n.nodeType === 1 && hop < 8) {
        var pos = getComputedStyle(n).position;
        if (pos === "fixed" || pos === "sticky") return 1;
        n = n.parentNode; hop++;
      }
      return 0;
    };
    var flush = function (beacon) {
      if (!buf.length) return;
      var body = JSON.stringify({ sid: sid, page: page, vw: innerWidth, clicks: buf });
      buf = [];
      try {
        if (beacon && navigator.sendBeacon) navigator.sendBeacon("/api/heat", new Blob([body], { type: "application/json" }));
        else fetch("/api/heat", { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true }).catch(function () {});
      } catch (e) {}
    };
    document.addEventListener("click", function (e) {
      if (sent >= CAP) return;
      /* Only a real finger or mouse. The Glutathione gallery advances its slides by calling
         .click() on its own dot buttons; those events are untrusted and carry no position
         (clientX 0, clientY 0), so they were painted as taps on the page's left edge. A
         keyboard Enter on a button has detail 0 and no position either. */
      if (!e.isTrusted || e.detail === 0 || (e.clientX === 0 && e.clientY === 0)) return;
      var de = document.documentElement;
      var docH = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0) || 1;
      var py = (e.pageY != null ? e.pageY : e.clientY + (window.pageYOffset || 0));
      var sc = null; try { sc = screenOf(e.target); } catch (er) { sc = null; }
      var c = {
        x: Math.round(Math.max(0, Math.min(1, e.clientX / (innerWidth || 1))) * 10000) / 10000,
        y: Math.round(Math.max(0, Math.min(1, py / docH)) * 10000) / 10000,
        h: Math.round(docH),
        el: label(e.target),
        f: pinned(e.target)
      };
      if (sc) {
        c.p = page + "/@" + sc.name;
        if (sc.S.kind === "panel") {         // position inside the panel, which is itself pinned to the screen
          var r = sc.el.getBoundingClientRect();
          c.x = Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1))) * 10000) / 10000;
          c.y = Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / (r.height || 1))) * 10000) / 10000;
          c.h = Math.round(r.height); c.f = 0;
        }
      }
      buf.push(c);
      sent++;
      if (buf.length >= 10) flush(false);
    }, { capture: true, passive: true });
    setInterval(function () { flush(false); }, 8000);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(true); });
    addEventListener("pagehide", function () { flush(true); });
  } catch (e) { /* a heat map must never break a page */ }
})();
