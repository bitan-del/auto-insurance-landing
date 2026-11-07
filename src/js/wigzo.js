/* Wigzo web tracker (marketing automation / web push / cart recovery).

   Loaded as <script src="/js/wigzo.js" async></script> from the <head> of each
   customer-facing landing page. Wigzo's dashboard hands you the snippet to paste
   inline into every page; it lives in this one file instead because the org key
   below is the only part that ever changes, and a wrong key fails SILENTLY — the
   script still loads and simply records nobody. One file = one place to fix it.

   Two deliberate changes from the vendor snippet:
     - hoisted out of its <script> tag so it can be served as a .js file
     - '//app.wigzo.com/...' -> 'https://app.wigzo.com/...' (the site is HTTPS-only;
       protocol-relative URLs only matter for http pages we do not serve)

   NOT on /order — that page is the order-modal iframe inside the landing page, so
   it would report a second Wigzo pageview for one real visit. NOT on builder.html
   or any /admin view either: our own sessions are not customer traffic.
   Builder pages at /p/<slug> get this tag injected by server/pages.js. */

(function () {
  // Blank in this copy: the original key is Nutriherbs' Wigzo account. Paste this business's
  // own org key here to turn Wigzo on; while blank the tracker never loads.
  var ORG_KEY = "";
  if (!ORG_KEY) return;

  (function (w, i, g, z, o) {
    var a, m;
    w["WigzoObject"] = o;
    w[o] = w[o] || function () { (w[o].q = w[o].q || []).push(arguments); };
    w[o].l = 1 * new Date();
    w[o].h = z;
    a = i.createElement(g);
    m = i.getElementsByTagName(g)[0];
    a.async = 1;
    a.src = z;
    m.parentNode.insertBefore(a, m);
  })(window, document, "script", "https://app.wigzo.com/wigzo.compressed.js", "wigzo");

  // queues until wigzo.compressed.js lands, so async loading is safe
  window.wigzo("configure", ORG_KEY);

  /* ---------------------------------------------------------------- PRODUCT VIEW

     Wigzo fires its own `productview` only on Shopify and Salla stores: the SDK's
     helpers.productPageHandler needs the URL to contain "products" AND
     isShopifyStore() to be true, and sallaTrackEventProductView needs window.Salla.
     Neither holds on this host, so our landing pages reported only the generic
     `view` event and Wigzo's product catalog stayed empty — nothing for a
     "viewed but did not buy" journey to fire on.

     So we hand-fire the same two calls the vendor's own plugin builds make:
       wigzo("index", {...})             -> POST /learn/<org>/product/push/<visitor>
       wigzo("track", "productview", u)  -> POST /learn/<org>/productview/<visitor>

     A page opts in by setting window.NH_WIGZO_PRODUCT before this file runs (same
     pattern as window.NH_PIXEL_ID in app.js). Pages that don't set it are untouched.

     IDENTITY IS THE CANONICAL URL, NOT THE ADDRESS BAR. g.track overwrites the
     event's `u` with <link rel=canonical> no matter what we pass, and this org has
     force_canonical_url on, so the index payload must use that same canonical or
     the productview never joins to the indexed product. */
  var declared = window.NH_WIGZO_PRODUCT;
  if (!declared) return;

  // first non-empty content= among the given selectors
  function metaContent() {
    for (var i = 0; i < arguments.length; i++) {
      var el = document.querySelector(arguments[i]);
      var v = el && (el.getAttribute("content") || "").trim();
      if (v) return v;
    }
    return "";
  }

  function productUrl() {
    var el = document.querySelector("link[rel=canonical]");
    var href = el && (el.getAttribute("href") || "").trim();
    // Same resolution as the SDK's fetchCanonicalURL. The no-canonical fallback
    // drops the query on purpose: otherwise every utm/fbclid variant of the page
    // would index as its own product.
    if (!href) return location.origin + location.pathname;
    return href.indexOf("http") === 0 ? href : location.origin + href;
  }

  /* Price and MRP live from the pack picker, like app.js does for the pixel, so a
     price edit in the HTML cannot leave a stale figure in Wigzo's recovery emails.
     Strings, because that is how Wigzo documents price / previousPrice. */
  function selectedPack() {
    var el = document.querySelector('input[name="pack"]:checked');
    if (!el) return {};
    return { price: num(el.getAttribute("data-price")), previousPrice: num(el.getAttribute("data-mrp")) };
  }

  function num(v) { return v ? String(Number(v)) : ""; }

  // Wigzo stores whatever it is handed, so an empty key is a blank field in the
  // dashboard rather than a missing one. Drop them instead.
  function compact(o) {
    var out = {};
    for (var k in o) { if (o.hasOwnProperty(k) && o[k] !== "" && o[k] != null) out[k] = o[k]; }
    return out;
  }

  function sendProductView() {
    if (window.__nhWigzoProductSent) return; // one per page load, the SDK does not dedupe
    window.__nhWigzoProductSent = true;

    var url = productUrl();
    var pack = selectedPack();
    var title = declared.title || metaContent('meta[property="og:title"]') || document.title;
    var description = declared.description ||
      metaContent('meta[property="og:description"]', 'meta[name=description]');
    var image = declared.image ||
      metaContent('meta[property="og:image:secure_url"]', 'meta[property="og:image"]');
    var price = declared.price || pack.price || "";
    var author = declared.author || "";
    var language = declared.language ||
      ((document.documentElement.getAttribute("lang") || "en").split("-")[0]);

    // Catalog upsert. Field names are the ones g.index itself sends on Shopify, and
    // canonicalUrl (lowercase u) is mandatory — g.index returns early without it.
    var indexed = compact({
      canonicalUrl: url,
      productId: declared.productId || "",
      title: title,
      description: description,
      price: price,
      image: image,
      author: author,
      language: language,
    });

    /* Wigzo's documented payload for a custom (non-Shopify/Salla) productview. It
       spells the URL canonicalURL here and canonicalUrl in the index call above —
       vendor inconsistency, not a typo; productUrl carries the same value, which is
       how the docs list it. `firstname` is deliberately absent: on a landing page
       the visitor is anonymous at page view, and Wigzo's own identify call is what
       attaches a name once the order form collects one. */
    var viewed = compact({
      canonicalURL: url,
      productUrl: url,
      productId: declared.productId || "",
      title: title,
      price: price,
      previousPrice: declared.previousPrice || pack.previousPrice || "",
      description: description,
      image: image,
      category: declared.category || "",
      tags: declared.tags || "",
      author: author,
      language: language,
    });

    window.wigzo("index", indexed);
    window.wigzo("track", "productview", viewed);

    /* Both calls are fire-and-forget into a vendor SDK that reports nothing back, so
       without this there is no way to see what a real page actually sent — and the
       first cut of this file shipped the wrong productview shape (a bare URL string
       instead of the documented object) with nothing to catch it. Mirror it:
       `__nhWigzo` in the console on any product page shows exactly what went out. */
    window.__nhWigzo = { index: indexed, productview: viewed };
  }

  /* Waits for the DOM because the price lives in the pack picker in <body>. Either
     branch still lands ahead of the SDK: it drains the call queue at the tail of
     g.main(), which runs after window.onload and after the org-config response, so
     FEATURES and the visitor cookie are both in place by then. */
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", sendProductView);
  } else {
    sendProductView();
  }
})();
