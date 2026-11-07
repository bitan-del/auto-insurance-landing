/* ═══════════════════════════════════════════════════════════
   Buy Now → 5-step checkout modal
   Pack data is read from the page's variant picker at open time,
   so the modal can never drift out of sync with the buy box.
   Orders post to /api/glu/*, which writes to its own glu_orders table; card
   details are only ever handled by Razorpay's own checkout, never by us.
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const $  = (s, c) => (c || document).querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const $$ = (s, c) => Array.from((c || document).querySelectorAll(s));

  const overlay = $('#coOverlay');
  if (!overlay) return;

  const modal   = $('.co-modal', overlay);
  const packsEl = $('#coPacks');
  const nextBtn = $('#coNext');
  const backBtn = $('#coBack');
  const closeBtn= $('#coClose');
  const steps   = $$('.co-step', overlay);
  const panels  = $$('.co-panel', overlay);

  const FREE_SHIPPING_OVER = 0;    // free shipping on every order -- mirrors GLU_FREE_SHIPPING_OVER
  const SHIPPING_FEE       = 0;

  /* ── page mode ────────────────────────────────────────────────────────────
     /Glutathione runs this as a MODAL with one panel per step. /glutathione-2
     runs the same five panels as a full CHECKOUT PAGE in two visual steps,
     because that is the shape of the funnel it is copying: "Shipping" (contact
     + address) then "Your Info" (pack + add-ons + payment).

     window.NH_CO_LAYOUT.groups maps each visual step onto the panels it shows
     and validates at once. Absent — which is every other page — nothing below
     changes: GROUPS stays null and every branch falls back to the one-panel-per-
     step behaviour /Glutathione has always had. The order pipeline, the drafts,
     the pixel events and the Razorpay handoff are shared, untouched, on purpose:
     two checkouts posting to one endpoint is how they drift apart. */
  const LAYOUT = window.NH_CO_LAYOUT || null;
  const GROUPS = (LAYOUT && LAYOUT.groups) || null;   // e.g. [[2,3],[1,4,5]]
  const LAST   = GROUPS ? GROUPS.length : 5;
  const inPage = !!GROUPS;
  const panelsOf = n => (GROUPS ? GROUPS[n - 1] : [n]);
  /* Flips true after the first goTo, so the load-time open() does not scroll. */
  let pageScrolled = false;

  let step = 1;
  let selected = null;
  const addons = new Map();         // id -> { name, price }              // { id, name, qty, price, mrp, off, perDay, badge }
  let lastFocus = null;

  const inr = n => '₹' + Number(n).toLocaleString('en-IN');

  /* ── read the live variant picker ─────────────────────────── */
  function readPacks() {
    return $$('input[name="pack"]').map(input => {
      const label = document.querySelector('label[for="' + input.id + '"]');
      const txt = sel => {
        const el = label && label.querySelector(sel);
        return el ? el.textContent.trim() : '';
      };
      return {
        id:     input.id,
        name:   txt('.pack-name'),
        qty:    txt('.pack-qty'),
        price:  Number(input.dataset.price),
        prepaid: Number(input.dataset.prepaid || input.dataset.price),
        mrp:    Number(input.dataset.compare),
        off:    txt('.pack-off'),
        perDay: txt('.capsule-per'),
        badge:  txt('.variant-tags'),
        /* Optional per-pack photograph — one bottle, two, three. Only
           /glutathione-2's checkout sets data-shot, so /Glutathione's cards are
           unchanged and render without an image exactly as before. */
        shot:   input.dataset.shot || '',
        checked: input.checked
      };
    });
  }



  /* ── returning customer: remember their own details ─────────────────────────
     The browser's saved-profile data cannot be READ by a page — there is no API,
     deliberately, or any site could harvest your address silently. What a page can
     do is (a) be marked up so the browser OFFERS it (the <form> + autocomplete +
     name attributes handle that), and (b) remember what THIS customer typed here
     before. This is (b).

     Stays on their device, never sent anywhere, and holds nothing they did not type
     into this form themselves. Cleared with one call if they ask. */
  const MEM_KEY = 'nh_glu_checkout_v1';
  const MEM_FIELDS = ['coName', 'coPhone', 'coEmail', 'coHouse', 'coAddr', 'coPin', 'coCity', 'coState'];

  const rememberDetails = () => {
    try {
      const out = {};
      MEM_FIELDS.forEach(id => { const el = $('#' + id); if (el && el.value.trim()) out[id] = el.value.trim(); });
      if (Object.keys(out).length) localStorage.setItem(MEM_KEY, JSON.stringify(out));
    } catch (e) { /* private mode, quota, storage blocked — never break checkout for this */ }
  };

  const restoreDetails = () => {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(MEM_KEY) || 'null'); } catch (e) { return false; }
    if (!saved || typeof saved !== 'object') return false;
    let filled = 0;
    MEM_FIELDS.forEach(id => {
      const el = $('#' + id);
      if (el && !el.value.trim() && saved[id]) { el.value = saved[id]; filled++; }
    });
    if (filled) {
      renderAddrPreview();
      const bar = $('#coRestored');
      if (bar) bar.hidden = false;
    }
    syncEmail(); syncPlace();
    return filled > 0;
  };

  const forgetDetails = () => {
    try { localStorage.removeItem(MEM_KEY); } catch (e) {}
    lookupDone = 'cleared';   // do not immediately re-fill from the last order
    MEM_FIELDS.forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
    const bar = $('#coRestored');
    if (bar) bar.hidden = true;
    renderAddrPreview(); syncPlace();
  };

  const forgetBtn = $('#coForget');
  if (forgetBtn) forgetBtn.addEventListener('click', forgetDetails);

  /* ── repeat customer: prefill from their last order ─────────────────────────
     Once a full 10-digit number is in, ask the backend whether that phone has a
     COMPLETED order and reuse its delivery address. Reorders then take one tap.

     Only fills fields the customer has left EMPTY, so it can never overwrite an
     address they are in the middle of typing, and the bar below makes it obvious
     what happened and how to undo it. The endpoint is rate-limited server-side —
     see its note in server.js for why that matters. */
  let lookupDone = '';
  const lookupCustomer = () => {
    const ph = ($('#coPhone') && $('#coPhone').value || '').replace(/\D/g, '');
    if (ph.length !== 10 || lookupDone === ph) return;
    lookupDone = ph;
    fetch('/api/customer/lookup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: ph }),
    })
      .then(r => r.json())
      .then(d => {
        if (!d || !d.ok || !d.found) return;
        let filled = 0;
        const put = (el, v) => { if (el && v && !el.value.trim()) { el.value = v; filled++; } };
        put($('#coName'), d.name);
        put(fields.addr, d.address);
        put(fields.pin, d.pincode);
        put(fields.city, d.city);
        put(fields.state, d.state);
        if (!filled) return;
        const bar = $('#coRestored');
        if (bar) {
          bar.hidden = false;
          const label = bar.querySelector('span');
          if (label) label.textContent = 'Welcome back — filled in from your last order.';
        }
        renderAddrPreview(); syncPlace();
      })
      .catch(() => { /* offline or rate-limited: the form still works as normal */ });
  };
  const phoneEl = $('#coPhone');
  if (phoneEl) {
    phoneEl.addEventListener('input', () => {
      phoneEl.value = phoneEl.value.replace(/\D/g, '').slice(0, 10);
      if (phoneEl.value.length === 10) lookupCustomer();
    });
    phoneEl.addEventListener('blur', lookupCustomer);
  }

  /* ── Meta Pixel events ──────────────────────────────────────────────────────
     Same pixel as /ashwagold-10g, and the same event vocabulary app.js uses there
     (ViewContent / AddToCart / InitiateCheckout / AddAddressInfo), so the two
     landing pages report into one funnel and can be compared like for like.

     Payload shape is fbContents() from app.js: content_type, content_ids, contents,
     num_items, value, currency — Meta needs these to attribute revenue and to build
     lookalikes off actual cart value rather than bare event counts.

     Purchase is not fired from this file at all: stashPurchase() further down hands
     it to the thank-you page, which fires it there, and only once an order row
     actually exists - a verified payment or a placed COD order. Opening the
     Razorpay window is not a sale and does not report one. */
  const FB_SKU = { 'pack-one': 'NH-GLU-30', 'pack-two': 'NH-GLU-60', 'pack-three': 'NH-GLU-90' };
  /* Add-on SKUs, kept separate so the bump reports as its own product in
     Events Manager rather than muddying the pack's numbers. */
  const FB_ADDON_SKU = { 'vitamin-e': 'NH-VITE-60', 'aloe-vera': 'NH-ALOE-60', 'grape-seed': 'NH-GRAPE-90' };
  const fbReady = () => typeof window.fbq === 'function';
  const fbTrack = (event, params) => {
    if (!fbReady()) return;
    try { window.fbq('track', event, params || {}); } catch (e) {}
  };
  const fbContents = (p) => {
    const sku = FB_SKU[p.id] || p.id;
    return {
      content_type: 'product',
      content_ids: [sku],
      content_name: p.qty || p.name || '',
      contents: [{ id: sku, quantity: 1, item_price: p.price }],
      num_items: 1,
      value: p.price,
      currency: 'INR',
    };
  };
  const fbCurrent = () => {
    const packs = readPacks();
    return (selected && packs.find(p => p.id === selected.id)) || packs[0] || null;
  };

  /* ViewContent — once, when the product is actually on screen rather than at load,
     so a bounce that never saw the product does not count as a view. */
  (function () {
    const box = document.querySelector('.product-info') || document.querySelector('.product');
    if (!box || !('IntersectionObserver' in window)) return;
    let fired = false;
    const io = new IntersectionObserver(entries => {
      entries.forEach(e => {
        if (!e.isIntersecting || fired) return;
        fired = true; io.disconnect();
        const p = fbCurrent();
        if (p) fbTrack('ViewContent', { ...fbContents(p), content_category: 'Skin Glow \u2014 product viewed' });
      });
    }, { threshold: 0.4 });
    io.observe(box);
  })();

  /* AddToCart — opening the checkout with a pack chosen is this page's add-to-cart;
     there is no separate cart. Fires once per open, deduped on the pack. */
  let lastAtc = null;
  const fbAddToCart = () => {
    const p = fbCurrent();
    if (!p || lastAtc === p.id) return;
    lastAtc = p.id;
    fbTrack('AddToCart', { ...fbContents(p), content_category: 'Skin Glow \u2014 pack chosen' });
  };

  /* InitiateCheckout — step 1 -> 2, i.e. a pack is locked in and they are giving
     details. AddAddressInfo — reaching the address step. AddPaymentInfo — reaching
     payment with a method selected. */
  /* ── Advanced Matching: REMOVED, 21 Sep 2026 ──────────────────────────────
     There used to be an fbMatch() here that hashed the customer's name, phone
     and email into the pixel by calling

         fbq('init', '__META_PIXEL_ID__', { ph, em, fn })

     part-way through the checkout, from fbStep() at n >= 3. That is Meta's
     documented way to supply Advanced Matching by hand, and it is fine on a
     first init. Calling it on an ALREADY-INITIALISED pixel is not: from that
     moment fbevents accepts every subsequent event — its own eventCount keeps
     climbing, and fbq('track', ...) returns without throwing — and transmits
     none of the ones carrying a full fbContents() payload. Nothing in the page
     looks wrong. The events simply never leave the browser.

     Measured, not guessed. Spying on all four channels fbevents can send
     through (img, sendBeacon, fetch, XHR) while walking the checkout:

         with the re-init     PageView, AddToCart, InitiateCheckout        (3 of 5)
         without the re-init  ... plus AddAddressInfo, AddPaymentInfo      (5 of 5)

     fbevents reported eventCount 5 in both cases, which is why this was
     invisible for so long. /Glutathione's modal had the identical fault and had
     been losing AddAddressInfo, the add-ons ViewContent and AddPaymentInfo on
     every checkout since the file was written.

     Trading two whole funnel events for a marginal lift in match quality is the
     wrong way round, so the re-init is gone. Matching is not lost: src/server/
     capi.js already mirrors events server-side with SHA-256 name/phone/email
     through buildUserData(), deduplicated against the browser pixel on
     event_id, which is the better source anyway.

     If you are tempted to put this back: don't, unless you have re-run the
     four-channel spy above and can show all five events leaving the browser. */

  let fbStepSeen = {};
  const fbStep = (n) => {
    if (fbStepSeen[n]) return;
    fbStepSeen[n] = true;
    const p = fbCurrent();
    if (!p) return;
    /* NO fbMatch() HERE ANY MORE. See the block where fbMatch used to live: the
       re-init it performed made fbevents accept every later event and send none
       of them, which cost this funnel AddAddressInfo and AddPaymentInfo on
       every single checkout. */
    /* content_category names the funnel stage in plain words, so Events Manager and
       Pixel Helper read as a sequence instead of six rows of the same product name. */
    const at = (stage) => ({ ...fbContents(p), content_category: 'Skin Glow \u2014 ' + stage });
    if (n === 2) fbTrack('InitiateCheckout', at('checkout opened'));
    if (n === 3) fbTrack('AddAddressInfo', at('address entered'));
    if (n === 4) fbTrack('ViewContent', at('add-ons shown'));
    if (n === 5) fbTrack('AddPaymentInfo', at('payment step'));
  };

  /* An add-on taken during checkout is a real AddToCart — same event as the pack,
     distinguished by content_category so the two read apart in Events Manager. */
  const fbAddon = (id, name, price) => {
    const sku = FB_ADDON_SKU[id] || id;
    fbTrack('AddToCart', {
      content_type: 'product',
      content_ids: [sku],
      content_name: name || id,
      contents: [{ id: sku, quantity: 1, item_price: price }],
      num_items: 1,
      value: price,
      currency: 'INR',
      content_category: 'Skin Glow — add-on taken',
    });
  };

  /* Search — the society lookup. Genuinely useful signal: it separates people who
     got as far as entering a delivery address from people who only browsed. */
  const fbSearch = (q) => fbTrack('Search', { search_string: q, content_category: 'address' });

  function renderPacks() {
    const packs = readPacks();
    if (!packs.length) return;
    if (!selected || !packs.some(p => p.id === selected.id)) {
      selected = packs.find(p => p.checked) || packs[0];
    }

    packsEl.innerHTML = packs.map((p, i) => {
      const saving = p.mrp - p.price;
      const badgeCls = i === packs.length - 1 ? 'co-pk-badge--gold' : 'co-pk-badge--lime';
      return `
        <label class="co-pack${p.id === selected.id ? ' is-selected' : ''}" data-pack="${p.id}">
          ${p.badge ? `<span class="co-pk-badge ${badgeCls}">${p.badge}</span>` : ''}
          <input type="radio" name="copack" value="${p.id}"${p.id === selected.id ? ' checked' : ''}>
          ${p.shot ? `<img class="co-pk-shot" src="${p.shot}" alt="" width="520" height="520" decoding="async">` : ''}
          <span class="co-pk-left">
            <span class="co-pk-name">${p.qty}</span>
            <span class="co-pk-sub">Just ${p.perDay}${saving > 0 ? ' · save ' + inr(saving) : ''}</span>
          </span>
          <span class="co-pk-right">
            <span class="co-pk-price">${inr(p.price)}</span>
            <span class="co-pk-mrp">${inr(p.mrp)}</span>
            <span class="co-pk-off">${p.off}</span>
          </span>
        </label>`;
    }).join('');

  }

  /* Delegated, so re-rendering the list can't leave stale handlers behind.
     A label click fires twice (label + forwarded input); the id guard makes
     the second pass a no-op instead of clearing the selection. */
  packsEl.addEventListener('click', e => {
    const el = e.target.closest('.co-pack');
    if (!el) return;
    const id = el.dataset.pack;
    if (!selected || selected.id !== id) {
      selected = readPacks().find(p => p.id === id) || selected;
      const pageInput = document.getElementById(id);   // keep the page picker in step
      if (pageInput && !pageInput.checked) {
        pageInput.checked = true;
        pageInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    renderPacks();
  });

  /* ── frequently-bought-together ───────────────────────────── */
  $$('.co-addon').forEach(row => {
    const btn = $('.co-addon-btn', row);
    if (!btn) return;
    btn.addEventListener('click', () => {
      const id = row.dataset.addon;
      if (addons.has(id)) {
        addons.delete(id);
        row.classList.remove('is-added');
        btn.textContent = 'Add';
      } else {
        const price = Number(row.dataset.price);
        addons.set(id, { name: row.dataset.name, price });
        row.classList.add('is-added');
        btn.textContent = 'Added';
        fbAddon(id, row.dataset.name, price);
      }
      renderSummary();
    });
  });

  const addonTotal = () => [...addons.values()].reduce((t, a) => t + a.price, 0);

  /* ── summary ──────────────────────────────────────────────── */
  /* Every price on the page is the COD price, so this only ever subtracts. The same
     rule runs server-side in GLU_PACKS and that copy is the one that charges -- these
     numbers are the explanation, not the arithmetic. */
  const prepaidCut = p => Math.max(0, (p.price || 0) - (p.prepaid || p.price || 0));
  const payMethod  = () => (($('input[name="copay"]:checked') || {}).value === 'cod' ? 'cod' : 'online');
  const unitPrice  = () => selected.price - (payMethod() === 'cod' ? 0 : prepaidCut(selected));

  function renderSummary() {
    const el = $('#coSummary');
    if (!el || !selected) return;
    const method = payMethod();
    const cut    = method === 'cod' ? 0 : prepaidCut(selected);
    const unit   = selected.price - cut;
    const extras = addonTotal();
    const goods  = unit + extras;
    const ship   = goods >= FREE_SHIPPING_OVER ? 0 : SHIPPING_FEE;
    const total  = goods + ship;
    const addonRows = [...addons.values()].map(a =>
      `<div class="co-sum-row co-sum-row--add"><span>+ ${a.name}</span><b>${inr(a.price)}</b></div>`).join('');
    el.innerHTML = `
      <div class="co-sum-row"><span>${selected.name} — ${selected.qty}</span><b>${inr(selected.price)}</b></div>
      ${addonRows}
      ${cut > 0 ? `<div class="co-sum-row co-sum-row--cut"><span>Online payment discount</span><b>− ${inr(cut)}</b></div>` : ''}
      <div class="co-sum-row"><span>You save</span><b>${inr(selected.mrp - unit)}</b></div>
      <div class="co-sum-row"><span>Delivery</span>
        ${ship === 0 ? '<b class="co-sum-free">FREE</b>' : `<b>${inr(ship)}</b>`}</div>
      <div class="co-sum-row"><span>Payment</span><b>${method === 'cod' ? 'Cash on Delivery' : 'Pay online'}</b></div>
      <div class="co-sum-row co-sum-row--total"><span>Total</span><b>${inr(total)}</b></div>`;

    /* Worth naming on the option itself, not only in the maths underneath it. */
    const note = $('#coPrepaidNote');
    const save = prepaidCut(selected);
    if (note) {
      // the amount is the part worth reading, so it carries the weight and the colour
      note.innerHTML = save > 0
        ? `<b>Save ${inr(save)}</b> · UPI, cards, net banking · FREE delivery`
        : 'UPI, cards, net banking &middot; FREE delivery';
    }
    /* The pill repeats the saving where the eye lands first — on the option's title. Hidden
       outright when a pack has no prepaid discount, so it can never promise a zero saving. */
    const paySave = $('#coPaySave');
    if (paySave) {
      paySave.textContent = save > 0 ? `Save ${inr(save)}` : '';
      paySave.hidden = !(save > 0);
    }
    /* The COD price struck through next to the prepaid one. This is the part that actually
       persuades — the customer sees the cheaper number instead of computing it from a promise.
       Both figures come from the pack, so they can never drift from what is charged. */
    const payPrice = $('#coPayPrice');
    if (payPrice) {
      payPrice.innerHTML = save > 0
        ? `<s>${inr(selected.price)}</s><b>${inr(selected.price - save)}</b>`
        : '';
      payPrice.hidden = !(save > 0);
    }
  }

  /* ── validation ───────────────────────────────────────────── */
  const setErr = (id, msg) => {
    const field = $('#' + id);
    const slot  = $(`[data-err="${id}"]`);
    if (field) field.classList.toggle('is-bad', !!msg);
    if (slot)  slot.textContent = msg || '';
    return !msg;
  };

  /* In page mode a visual step covers several panels, so every one of them is
     validated and EVERY error is painted — `every()` would stop at the first
     bad field and leave the rest looking fine. */
  function validate(which) {
    if (GROUPS) return panelsOf(which).reduce((ok, p) => validateOne(p) && ok, true);
    return validateOne(which);
  }

  function validateOne(which) {
    // step 2 is Contact (it used to be 3 — the add-on upsell moved after it)
    if (which === 2) {
      const name  = $('#coName').value.trim();
      const phone = $('#coPhone').value.trim();
      const email = $('#coEmail').value.trim();
      let ok = true;
      ok = setErr('coName',  name.length >= 2 ? '' : 'Please enter your name.') && ok;
      ok = setErr('coPhone', /^[6-9]\d{9}$/.test(phone) ? '' : 'Enter a valid 10-digit mobile number.') && ok;
      ok = setErr('coEmail', (!email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ? '' : 'Enter a valid email or leave it blank.') && ok;
      return ok;
    }
    // step 3 is Address (the add-on upsell moved after it)
    if (which === 3) {
      let ok = true;
      // city / state are folded under the pincode; an error on a field nobody can see helps nobody
      if ($('#coCity').value.trim().length < 2 || $('#coState').value.trim().length < 2) openCityState(false);
      ok = setErr('coAddr',  $('#coAddr').value.trim().length  >= 6 ? '' : 'Please enter your address.') && ok;
      ok = setErr('coPin',   /^\d{6}$/.test($('#coPin').value.trim()) ? '' : 'Enter a valid 6-digit pincode.') && ok;
      ok = setErr('coCity',  $('#coCity').value.trim().length  >= 2 ? '' : 'Please enter your city.') && ok;
      ok = setErr('coState', $('#coState').value.trim().length >= 2 ? '' : 'Please enter your state.') && ok;
      return ok;
    }
    return true;
  }

  /* ── step machine ─────────────────────────────────────────── */
  /* Half-filled form -> a partial lead, exactly as the AshwaGold checkout does (8 Sep 2026, owner:
     "I want calls to go to the glutathione page as well"). Posted once the contact step is valid and
     again with the address, so Priya can call whoever stops here; the server closes the lead when
     /api/glu/order lands, so a finished order never looks abandoned. Step numbers are the Insights
     funnel's: 1 Pack, 2 Contact, 3 Address, 4 Payment. */
  /* How each of the five panels paints the FOUR progress dots: which one is current, and how
     many behind it are done. The add-ons screen owns NO dot — it is a bonus offer sitting between
     Address and Payment, and lighting Payment's number there made it read as though add-ons WAS
     step 4. It shows three done and nothing current, so the bar says "Payment next" without
     claiming they are already on it. */
  const DOTS = {
    1: { active: 1, done: 0 },
    2: { active: 2, done: 1 },
    3: { active: 3, done: 2 },
    4: { active: 0, done: 3 },   // add-ons — no number of its own
    5: { active: 4, done: 3 },
  };

  /* UI step -> Insights funnel step (1 Pack, 2 Contact, 3 Address, 4 Payment). Add-ons is UI
     step 4 and has no funnel step of its own, so it reports as Address — the stage the customer
     has actually completed by then. */
  const LEAD_STEP = { 1: 1, 2: 2, 3: 3, 4: 3, 5: 4 };

  /* ── half-filled capture ──────────────────────────────────────────────────────────────────────
     A half-filled form is posted as a partial lead so Priya can call whoever stops, and the server
     closes that lead when /api/glu/order lands, so a finished order never looks abandoned.

     CAPTURED THE WAY /js/app.js CAPTURES (14 Sep 2026): on every keystroke (debounced), on every
     step change, and on the way out through sendBeacon, needing a name OR a phone rather than both.
     Until today it fired ONLY when Continue was pressed past the Contact panel and only when name
     AND phone were both already valid, so anyone who typed their number and left was never saved at
     all: /Glutathione recorded 6 half-filled forms in a week against 43 people who reached Contact,
     and the Insights card read 0 on a day the funnel lost 103 visitors.

     ⚠️ ONE ROW PER BROWSER, ALWAYS — that is what makes posting on every keystroke safe rather than
     a flood of duplicates. upsertLead keys on session_id and merges every field it is given, so all
     of these posts collapse onto the same leads row. Three things hold that guarantee up:
       1. getSessionId() is resolved ONCE per page load. It used to mint a fresh id on EVERY call
          whenever localStorage throws (private mode, ITP, storage blocked) — harmless when it was
          called twice, a new row per keystroke now.
       2. the body is compared against the last one sent, so an event that changes nothing sends
          nothing — no request at all, not just no new row.
       3. nothing is posted once the order is placed, so the beacon that fires as we navigate to the
          thank-you page cannot land on top of the completed row behind it and rewrite its amount. */
  let lastDraft = '', draftTimer = null, draftStep = 0, orderPlaced = false;

  function draftBody() {
    if (!selected) return null;                       // collect() reads selected.id
    const d = collect();
    const name = (d.name || '').trim();
    const phone = String(d.phone || '');
    // a name OR a phone is enough to be worth saving; neither means there is nothing to call
    if (name.length < 2 && !/^[6-9]\d{9}$/.test(phone)) return null;
    return {
      sessionId: d.sessionId, fullName: name, phone: phone, email: d.email,
      // whatever is in the address fields right now — every one of them is merged onto the same row
      address: d.address, city: d.city, state: d.state, pincode: d.pincode,
      pack: d.sku, amount: unitPrice(), payment: d.payment,
      product: 'L-Glutathione Skin Glow', page: (window.NH_PAGE || '/Glutathione'),
      // the furthest step reached, never the current panel: going Back must not walk the lead back
      step: draftStep || leadStepOf(step) || 2, userAgent: navigator.userAgent,
    };
  }

  function postDraft(useBeacon) {
    if (orderPlaced) return;
    const body = draftBody();
    if (!body) return;
    const key = JSON.stringify(body);
    if (key === lastDraft) return;                    // nothing changed since the last send
    lastDraft = key;
    try {
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon('/api/lead', new Blob([key], { type: 'application/json' }));
      } else {
        fetch('/api/lead', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: key, keepalive: true }).catch(() => {});
      }
    } catch (e) { /* offline / blocked: the next event tries again */ }
  }

  const draftSoon = () => { clearTimeout(draftTimer); draftTimer = setTimeout(() => postDraft(false), 900); };

  /* Which Insights funnel step a visual step counts as. In page mode "Shipping"
     is Contact (2) — the customer is looking at it, not finished with it — and
     "Your Info" is Payment (4), which they only reach once the address validated. */
  const GROUP_LEAD = { 1: 2, 2: 4 };
  const leadStepOf = n => (GROUPS ? (GROUP_LEAD[n] || 0) : (LEAD_STEP[n] || 0));

  function saveDraft(n) {
    const s = leadStepOf(n);
    if (s > draftStep) draftStep = s;
    clearTimeout(draftTimer);
    postDraft(false);                                 // a step change is worth sending immediately
  }

  /* Typing anywhere in the checkout counts, and so does anything filled in FOR the customer that
     goes through fillEmpty() — the pincode lookup and "use my current location" both dispatch a
     real bubbling input event. (The Places autocomplete assigns .value directly and therefore asks
     for the save itself; see applyPlace.) Capture phase, so this one listener covers every panel
     without needing to know their markup. */
  ['input', 'change'].forEach(ev => overlay.addEventListener(ev, draftSoon, true));
  /* The last thing we know about someone who leaves. sendBeacon survives the page going away,
     which a fetch on pagehide does not reliably do — this is the event that turns "closed the tab
     on the contact panel" from nothing at all into a number Priya can ring. */
  window.addEventListener('pagehide', () => postDraft(true));
  // the admin heat map preview opens a step with this (js/heat.js, ?nh_heatmap=1&nh_screen=step-N)
  if (/[?&]nh_heatmap=1/.test(location.search)) window.__nhCoGoTo = (n) => goTo(n);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') postDraft(true); });

  function goTo(n) {
    /* The pixel's stage names are panel numbers, not visual steps. In page mode
       "Shipping" is the checkout opening, and arriving at "Your Info" means the
       address is in AND the payment step is on screen — both fire there. */
    /* ⚠️ InitiateCheckout is NOT fired on arrival any more. open() runs goTo(1) the moment this
       page loads, and it also fires AddToCart — so the two events left together for every
       visitor, a pair Meta cannot tell apart and learns nothing from. AddToCart stays on
       arrival (a pack is chosen); InitiateCheckout waits for the visitor to actually start —
       the first keystroke in their details (fbStartOnce, below) or the step-1 Continue here. */
    if (GROUPS) { if (n !== 1) { fbStep(2); fbStep(3); fbStep(5); } }
    else fbStep(n);
    rememberDetails();
    step = n;
    try { if (window.nhTrackStep) window.nhTrackStep(leadStepOf(n)); } catch (e) { /* ignore */ }
    try { saveDraft(n); } catch (e) { /* ignore */ }
    const show = panelsOf(n);
    panels.forEach(p => p.classList.toggle('is-active', show.indexOf(Number(p.dataset.panel)) !== -1));
    const d = GROUPS ? { active: n, done: n - 1 } : (DOTS[n] || { active: n, done: n - 1 });
    steps.forEach(s => {
      const i = Number(s.dataset.step);
      s.classList.toggle('is-active', i === d.active);
      s.classList.toggle('is-done', i <= d.done);
    });
    backBtn.hidden = n === 1;
    nextBtn.textContent = (LAYOUT && LAYOUT.labels && LAYOUT.labels[n - 1])
      || (n === LAST ? 'Place order' : 'Continue');
    if (show.indexOf(5) !== -1) renderSummary();
    if (inPage) {
      /* A page scrolls itself; the modal's inner scroller does not exist here.
         NOT on the first goTo though — open() runs on load, and scrolling the
         card into view there threw away the header and the reserved-cart bar
         before the customer had seen either of them. Only a real step change
         moves the page. */
      const card = $('.co-modal', overlay);
      if (card && pageScrolled) {
        window.scrollTo({ top: Math.max(0, card.getBoundingClientRect().top + window.scrollY - 90), behavior: 'smooth' });
      }
      pageScrolled = true;
    } else {
      $('.co-body', overlay).scrollTop = 0;
      const first = $('.co-panel.is-active input:not([type=radio]), .co-panel.is-active .co-pack', overlay);
      if (first && n !== 1) setTimeout(() => first.focus(), 60);
    }
  }

  /* -- order + payment --------------------------------------------------------
     Everything below talks to /api/glu/*, which writes to the glu_orders table
     ONLY. It shares nothing with the AshwaGold funnel except the generic,
     DB-free /api/razorpay/order helper.

     The server recomputes the price from its own list, so the numbers posted
     here are for the record, not the charge. */
  const SKU_OF = { 'pack-one': 'glu-30', 'pack-two': 'glu-60', 'pack-three': 'glu-90' };

  /* Same session id the rest of the site uses, so a visit and its order line up.

     ⚠️ RESOLVED ONCE, THEN HELD. Every lead posted from this page is keyed on this id — it is what
     makes an upsert an upsert — and the catch below runs whenever localStorage is unavailable
     (private window, iOS storage partitioning, a blocked third-party context). It used to mint a
     BRAND NEW id there on every call, which was survivable while two calls were made per checkout
     and is not now that a draft is saved on every keystroke: each post would have keyed a new row
     and one abandoned cart would have arrived as thirty. The memo makes the fallback stable for the
     life of the page, so the worst case is one row per page load instead of one per keystroke. */
  let sidMemo = '';
  const getSessionId = () => {
    if (sidMemo) return sidMemo;
    const mint = () => 'nh_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
      let id = localStorage.getItem('nh_sid');
      if (!id) {
        id = mint();
        localStorage.setItem('nh_sid', id);
      }
      sidMemo = id;
    } catch (e) { sidMemo = mint(); }
    return sidMemo;
  };

  let rzpLoading = null;
  const ensureRazorpay = () => {
    if (window.Razorpay) return Promise.resolve();
    if (rzpLoading) return rzpLoading;
    rzpLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('razorpay script blocked'));
      document.head.appendChild(s);
    });
    return rzpLoading;
  };

  const qp = (k) => { try { return new URLSearchParams(location.search).get(k) || ''; } catch (e) { return ''; } };

  /* The 2-bottle default test: count who SAW each default, once per session, so orders can be read
     against visitors and not just against each other. */
  try {
    if (window.NH_GLU_AB && !sessionStorage.getItem('nh_glu_ab_seen') && !qp('nh_ab')) {
      sessionStorage.setItem('nh_glu_ab_seen', '1');
      fetch('/api/glu/ab', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sid: getSessionId(), v: window.NH_GLU_AB }), keepalive: true }).catch(() => {});
    }
  } catch (e) { /* storage blocked: the test just counts this visitor less precisely */ }

  function collect() {
    const v = id => ($('#' + id) && $('#' + id).value || '').trim();
    const house = v('coHouse');
    return {
      sessionId: getSessionId(),
      sku: SKU_OF[selected.id] || selected.id,
      addons: [...addons.keys()],
      name: v('coName'), phone: v('coPhone').replace(/\D/g, ''), email: v('coEmail'),
      address: (house ? house + ', ' : '') + v('coAddr'),
      city: v('coCity'), state: v('coState'), pincode: v('coPin'),
      payment: ($('input[name="copay"]:checked') || {}).value || 'online',
      page: location.pathname, referrer: document.referrer || '', ua: navigator.userAgent,
      utm_source: qp('utm_source'), utm_medium: qp('utm_medium'), utm_campaign: qp('utm_campaign'),
      fbclid: qp('fbclid'), gclid: qp('gclid'),
      ab: window.NH_GLU_AB || '',
    };
  }

  const orderTotal = () => {
    const goods = unitPrice() + addonTotal();
    return goods + (goods >= FREE_SHIPPING_OVER ? 0 : SHIPPING_FEE);
  };

  /* Purchase is NOT fired here - it is stashed, and the thank-you page fires it.
     Same contract as fbStashPurchase() in /js/app.js, which is what /ashwagold-10g
     has always used: both thank-you pages read nh_purchase out of localStorage,
     fire Purchase on their own URL - which is what separates cod from prepaid -
     and clear the stash.

     Firing it here raced our own redirect. fbq sends the event asynchronously and
     location.href tears the document down in the same tick, so the call was being
     dropped, and Purchase never appeared on the thank-you page at all.

     Stashed only where money actually moved: a verified payment, or a placed COD
     order. Never on merely opening Razorpay. */
  const stashPurchase = (method, data, total, orderId, paymentId) => {
    const p = fbCurrent();
    const items = [{ id: (FB_SKU[selected.id] || selected.id), quantity: 1, item_price: selected.price }]
      .concat([...addons.entries()].map(([id, a]) => ({ id: FB_ADDON_SKU[id] || id, quantity: 1, item_price: a.price })));
    const nm = (data.name || '').trim().split(/\s+/);
    const payload = {
      payment_method: method,          // 'cod' | 'prepaid' - the page ignores a stash that is not its own
      order_id: orderId || '',
      payment_id: paymentId || '',
      content_ids: items.map(i => i.id),
      content_name: (p && p.qty) || '',
      contents: items,
      num_items: items.length,
      value: total,
      currency: 'INR',
      ts: Date.now(),                  // the thank-you page discards a stash older than 30 minutes
      /* Advanced Matching. The thank-you page trims and lower-cases these itself,
         then hands them to fbq('init'), which hashes them in the browser. */
      match: {
        em: (data.email || '').trim(),
        ph: data.phone ? '91' + String(data.phone).trim() : '',
        fn: nm[0] || '',
        ln: nm.slice(1).join(' '),
        ct: (data.city || '').trim(),
        st: (data.state || '').trim(),
        zp: (data.pincode || '').trim(),
        country: 'in',
      },
    };
    try { localStorage.setItem('nh_purchase', JSON.stringify(payload)); } catch (e) {}
  };

  const thankYouUrl = (path, orderId, pid) => {
    const raw = (($('#coName') && $('#coName').value) || '').trim().split(/\s+/)[0] || '';
    return path + '?id=' + encodeURIComponent(orderId || '') + '&name=' + encodeURIComponent(raw) +
      (pid ? '&pid=' + encodeURIComponent(pid) : '') + '&home=' + encodeURIComponent('/glutathione') +
      '&product=' + encodeURIComponent('L-Glutathione');
  };

  /* Full-panel state used for "sending you to payment" and for any hard failure. */
  function showNotice(title, msg, retry) {
    const body = $('.co-body', overlay);
    $('.co-steps', overlay).style.display = 'none';
    $('.co-actions', overlay).style.display = 'none';
    body.innerHTML =
      '<div class="co-done">' +
        '<div class="co-done-ring">' +
          '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="#8FE0A3" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12.5 5 5 11-11"/></svg>' +
        '</div><h2>' + esc(title) + '</h2><p>' + esc(msg) + '</p>' +
        (retry ? '<p style="margin-top:14px"><button type="button" class="co-cta" id="coRetry">Try again</button></p>' : '') +
      '</div>';
    if (retry) { const r = $('#coRetry'); if (r) r.addEventListener('click', () => location.reload()); }
  }

  let placing = false;
  async function placeOrder() {
    if (placing || !selected) return;
    placing = true;
    nextBtn.disabled = true;
    nextBtn.textContent = 'Placing order…';

    const data = collect();
    /* Our own arithmetic, sent for the record only. The moment the server answers we
       switch to ITS number: it recomputes from GLU_PACKS and is the row that will be
       collected against, so charging anything else would bill one price and record
       another. Only falls back to ours if the response somehow carries no amount. */
    let total = orderTotal();
    let orderId = '';

    try {
      const r = await fetch('/api/glu/order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...data, amount: total }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.orderId) throw new Error(j.message || 'order failed');
      orderId = j.orderId;
      /* The row in `leads` behind this cart is now a COMPLETED order (the server closed it), so
         nothing may post a partial over it again — not the debounced timer that may still be
         pending, and above all not the pagehide beacon that fires as we navigate to the thank-you
         page, which carried a draft `amount` of the pack price and would have written it over the
         real order total. Set before anything else awaits. */
      orderPlaced = true;
      clearTimeout(draftTimer);
      if (Number.isFinite(Number(j.amount)) && Number(j.amount) > 0) total = Number(j.amount);
    } catch (e) {
      placing = false;
      nextBtn.disabled = false;
      nextBtn.textContent = 'Place order';
      showNotice('We could not place that',
        'Something went wrong on our side and nothing has been charged. Please check your details and try once more.', false);
      return;
    }

    /* Cash on Delivery: the order is already confirmed server-side. */
    if (data.payment === 'cod') {
      stashPurchase('cod', data, total, orderId, null);
      location.href = thankYouUrl('/thank-you-cod', orderId, null);
      return;
    }

    /* Online: hand off to Razorpay. If the script itself is blocked we would
       otherwise strand a customer who has given us every detail - so that case
       falls back to COD too, exactly as an abandoned payment does. */
    let rj;
    try {
      const ro = await fetch('/api/razorpay/order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: total, orderId, sessionId: data.sessionId, pack: data.sku, fullName: data.name }),
      });
      rj = await ro.json().catch(() => ({}));
      if (!ro.ok || !rj.orderId) throw new Error(rj.error || 'razorpay order failed');
      await ensureRazorpay();
    } catch (e) {
      fallbackToCod(orderId, total, data);
      return;
    }

    showNotice('Opening secure payment…', 'Complete the payment in the window that just opened. Please do not close this tab.', false);

    const rzp = new Razorpay({
      key: rj.keyId,
      order_id: rj.orderId,
      amount: rj.amount,
      currency: rj.currency || 'INR',
      name: 'Nutriherbs',
      description: 'L-Glutathione with Multivitamins',
      prefill: { name: data.name, contact: data.phone, email: data.email },
      theme: { color: '#9DAA00' },
      handler: async function (resp) {
        try {
          const vr = await fetch('/api/glu/verify', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...resp, orderId, sessionId: data.sessionId }),
          });
          const vj = await vr.json().catch(() => ({}));
          if (!vj.ok) throw new Error('verify failed');
          stashPurchase('prepaid', data, total, orderId, resp.razorpay_payment_id);
        } catch (e) {
          /* Razorpay took the money but we could not confirm it here. Never leave a
             paid customer on an error - show the confirmation and let the webhook
             reconcile the row. */
        }
        location.href = thankYouUrl('/thank-you-prepaid', orderId, resp.razorpay_payment_id);
      },
      /* A window left open and untouched closes itself after 10 minutes, and closing is what places
         the order as COD below. 8 of 19 online attempts in a week never paid: every one had filled
         in everything, and the page could not help while the window sat there. (Someone who shuts
         the app is out of reach of any script — the server's WhatsApp ask covers them.) */
      timeout: 600,
      modal: { ondismiss: function () { fallbackToCod(orderId, total, data, rj.orderId); } },
    });
    rzp.on('payment.failed', function () { fallbackToCod(orderId, total, data, rj.orderId); });
    rzp.open();
  }

  /* The Blinkit model: a closed or failed payment window does not lose the sale -
     the order flips to Cash on Delivery and the customer lands on a confirmation
     rather than an error. keepalive so the flip still reaches the server while we
     are already navigating away. */
  let codFallbackDone = false;
  function fallbackToCod(orderId, total, data, rpOrderId) {
    if (codFallbackDone) return;
    codFallbackDone = true;
    try {
      fetch('/api/glu/fallback-cod', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, sessionId: data.sessionId, rpOrderId: rpOrderId || '' }), keepalive: true,
      });
    } catch (e) { /* best effort - the confirmation below still stands */ }
    /* The server withdraws the online-only discount when it flips this row to COD, so
       the sale is worth the COD price again. Mirror that here rather than reporting
       a prepaid total for an order nobody is paying online. Cannot read it back --
       we are navigating away and the flip is keepalive. */
    stashPurchase('cod', data, total + (selected ? prepaidCut(selected) : 0), orderId, null);
    location.href = thankYouUrl('/thank-you-cod', orderId, null);
  }

  /* InitiateCheckout on the first real keystroke in the checkout's own fields. Typed input
     only: a browser autofilling a returning visitor's saved details on load fires 'input'
     too, but untrusted and before anyone has touched the page, and must not count. */
  const fbStartOnce = (e) => {
    const t = e.target;
    if (!e.isTrusted || !t || !t.closest || !t.closest('.co-panel')) return;
    if (!/^(text|tel|email|search|number)$/i.test(t.type || 'text') && t.tagName !== 'TEXTAREA') return;
    fbStep(2);
    document.removeEventListener('input', fbStartOnce, true);
  };
  if (GROUPS) document.addEventListener('input', fbStartOnce, true);

  /* ── open / close ─────────────────────────────────────────── */
  function open() {
    lastFocus = document.activeElement;
    renderPacks();
    restoreDetails();
    fbAddToCart();
    goTo(1);
    overlay.hidden = false;
    if (inPage) { overlay.classList.add('is-open'); return; }   // it IS the page: nothing to reveal, nothing to lock
    document.body.classList.add('co-locked');
    void overlay.offsetWidth;            // force reflow so the transition runs
    overlay.classList.add('is-open');
    setTimeout(() => closeBtn.focus(), 80);
  }

  function close() {
    // In page mode there is nothing to close; the way out is the browser's back button.
    if (inPage) { if (LAYOUT.backHref) location.href = LAYOUT.backHref; return; }
    overlay.classList.remove('is-open');
    document.body.classList.remove('co-locked');
    setTimeout(() => { overlay.hidden = true; }, 220);
    if (lastFocus) lastFocus.focus();
  }

  /* ── wiring ───────────────────────────────────────────────── */
  $$('#buyNow, .sticky-buy-now-btn').forEach(b =>
    b.addEventListener('click', e => { e.preventDefault(); open(); }));

  closeBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !overlay.hidden) close();
  });

  backBtn.addEventListener('click', () => goTo(Math.max(1, step - 1)));
  nextBtn.addEventListener('click', () => {
    if (!validate(step)) return;
    if (step === LAST) { placeOrder(); return; }
    goTo(step + 1);
  });

  /* "Edit shipping details" on the page-mode summary — the reference funnel's own
     affordance for going back without losing what is already typed. */
  $$('[data-co-goto]').forEach(b2 =>
    b2.addEventListener('click', e => { e.preventDefault(); goTo(Number(b2.dataset.coGoto) || 1); }));


  // payment method selection
  $$('.co-payopt').forEach(opt => {
    opt.addEventListener('click', () => {
      $$('.co-payopt').forEach(o => o.classList.toggle('is-selected', o === opt));
      const r = $('input', opt); if (r) r.checked = true;
      renderSummary();
    });
  });

  // digits only where it matters, and clear errors as the user types
  ['coPhone', 'coPin'].forEach(id => {
    const el = $('#' + id);
    if (el) el.addEventListener('input', () => {
      el.value = el.value.replace(/\D/g, '');
      setErr(id, '');
    });
  });
  ['coName', 'coEmail', 'coAddr', 'coCity', 'coState'].forEach(id => {
    const el = $('#' + id);
    if (el) el.addEventListener('input', () => setErr(id, ''));
  });

  // keep the modal in step if the pack is changed on the page itself
  $$('input[name="pack"]').forEach(i =>
    i.addEventListener('change', () => { if (!overlay.hidden) renderPacks(); }));

  // simple focus trap
  overlay.addEventListener('keydown', e => {
    if (e.key !== 'Tab') return;
    const f = $$('button, input, [href], select, textarea', modal)
      .filter(el => !el.disabled && el.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  /* ── address auto-fill ──────────────────────────────────────────────────────
     Ported from the AshwaGold order form (js/app.js: initLocate + initPincodeAutofill)
     and pointed at the same two server endpoints, so there is one implementation of
     "where do you live" behind both pages.

       tap "Use my current location" -> GPS -> /api/reverse-geocode  (Google)
       type a 6-digit pincode        ->        /api/pincode          (India Post)

     GPS is only ever requested on the tap. Fields are filled only when EMPTY, so a
     lookup can never overwrite something the customer typed. Both lookups fail soft:
     on any error the form is exactly the plain typed form it was before. */
  /* ── fewer boxes to fill (24 Sep 2026) ─────────────────────────────────────
     Email waits behind a link; city and state are folded under the pincode and shown as one line
     once India Post has named them. Both open by themselves the moment they hold something or are
     needed, so nothing typed or restored is ever hidden. */
  function syncEmail() {
    const f = $('#coEmailField'), b = $('#coEmailAdd'), el = $('#coEmail');
    if (!f || !b || !el) return;
    if (el.value.trim()) { f.hidden = false; b.hidden = true; }
  }
  const emailAdd = $('#coEmailAdd');
  if (emailAdd) emailAdd.addEventListener('click', () => {
    const f = $('#coEmailField'); if (f) f.hidden = false;
    emailAdd.hidden = true;
    const el = $('#coEmail'); if (el) el.focus();
  });
  let cityStateOpen = false;
  function openCityState(focus) {
    const w = $('#coCityState'), pl = $('#coPinPlace');
    if (w) w.hidden = false;
    if (pl) pl.hidden = true;
    cityStateOpen = true;
    if (focus) { const c = $('#coCity'); if (c) c.focus(); }
  }
  function syncPlace() {
    if (cityStateOpen) return;
    const pl = $('#coPinPlace'), tx = $('#coPinPlaceText');
    const c = ($('#coCity') && $('#coCity').value || '').trim(), st = ($('#coState') && $('#coState').value || '').trim();
    if (!pl || !tx) return;
    pl.hidden = !(c && st);
    if (c && st) tx.textContent = c + ', ' + st;
  }
  const pinEdit = $('#coPinEdit');
  if (pinEdit) pinEdit.addEventListener('click', () => openCityState(true));

  const locBtn   = $('#coLocate');
  const locLabel = $('#coLocateLabel');
  const locHint  = $('#coLocateHint');
  const addrPrev = $('#coAddrPreview');
  const addrPrevTx = $('#coAddrPreviewText');
  const fields  = { house: $('#coHouse'), addr: $('#coAddr'), pin: $('#coPin'), city: $('#coCity'), state: $('#coState') };

  const setHint = (msg, bad) => {
    if (!locHint) return;
    locHint.hidden = !msg;
    locHint.textContent = msg || '';
    locHint.classList.toggle('is-error', !!bad);
  };
  const fillEmpty = (el, val) => {
    if (!el || !val || el.value.trim()) return;
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const renderAddrPreview = () => {
    if (!addrPrev) return;
    const parts = [fields.house, fields.addr, fields.city, fields.state].map(e => (e && e.value || '').trim()).filter(Boolean);
    const pin = (fields.pin && fields.pin.value || '').trim();
    let txt = parts.join(', ');
    if (pin) txt += (txt ? ' - ' : '') + pin;
    addrPrev.hidden = !txt;
    if (txt) addrPrevTx.textContent = txt;
  };
  Object.values(fields).forEach(el => el && el.addEventListener('input', renderAddrPreview));

  /* WHEN LOCATION IS REFUSED, SAY WHY — AND OFFER CHROME (owner, 25 Sep 2026).
     On Android the Instagram / Facebook browser refuses location for websites without even asking:
     all 8 Android taps in a week's recordings failed (one shopper tapped six times in 35 seconds),
     while the one iPhone tap worked. The button stays for everyone; when it is refused, a quiet line
     under it says so, and on Android inside those apps it carries an "Open in Chrome" link that
     reopens this checkout in Chrome — same pack, same ad parameters (so the ad keeps the credit),
     and the pack-test group carried over so a device does not switch groups. Nothing personal goes
     into the link: Chrome's own autofill puts the name and number back in one tap. iPhone gets no
     link — the apps there cannot hand a page to another browser reliably. */
  const UA = navigator.userAgent || '';
  const IN_APP = /FBAN|FBAV|FB_IAB|FBIOS|Instagram|Messenger|Line\//i.test(UA);
  const APP_NAME = /Instagram/i.test(UA) ? 'Instagram' : /Messenger/i.test(UA) ? 'Messenger' : /FBAN|FBAV|FB_IAB|FBIOS/i.test(UA) ? 'Facebook' : 'this app';
  const ANDROID = /Android/i.test(UA);
  function chromeLink() {
    const u = new URL(location.href);
    if (selected) u.searchParams.set('pack', selected.id);
    u.searchParams.set('nh_pick', '1');                                       // a choice now, not a default to test
    if (window.NH_GLU_AB) u.searchParams.set('nh_ab', String(window.NH_GLU_AB).replace('pack-', ''));
    u.searchParams.set('nh_from', 'iab');
    u.searchParams.delete('nh_heatmap');
    return 'intent://' + u.host + u.pathname + u.search
      + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(u.toString()) + ';end';
  }
  function refusedHint() {
    if (!locHint) return;
    locHint.textContent = '';
    locHint.hidden = false;
    locHint.classList.remove('is-error');
    locHint.classList.add('is-soft');
    if (IN_APP && ANDROID) {
      const a = document.createElement('a');
      a.href = chromeLink(); a.className = 'co-chrome'; a.textContent = 'Open in Chrome';
      locHint.append('Location is blocked inside ' + APP_NAME + '. ', a, ' to use it, or just type your pincode below.');
    } else if (IN_APP) {
      locHint.append('Location is turned off for ' + APP_NAME + ' on this phone \u2014 just type your pincode below.');
    } else {
      locHint.append('Location is blocked in this browser \u2014 just type your pincode below.');
    }
  }
  if (locBtn) {
    const idle = locLabel.textContent;
    locBtn.addEventListener('click', () => {
      if (!navigator.geolocation) { setHint('This browser cannot share a location — please type the address.', true); return; }
      locBtn.classList.add('is-busy'); locLabel.textContent = 'Finding your address…'; setHint('');
      navigator.geolocation.getCurrentPosition(pos => {
        const { latitude: lat, longitude: lon } = pos.coords;
        const acc = Math.round(pos.coords.accuracy || 0);   // radius of the fix, in metres
        lastFix = { lat: lat, lon: lon };
        fetch('/api/reverse-geocode?lat=' + lat + '&lon=' + lon)
          .then(r => r.json())
          .then(d => {
            locBtn.classList.remove('is-busy');
            if (!d || !d.ok) { locLabel.textContent = idle; setHint('Could not read your location — please search for your society below.', true); return; }
            /* Fill ONLY what is trustworthy at this radius. The street line is
               deliberately NOT filled: reverse-geocode answers with the nearest
               premise, which is how a Sector 119 flat came back as "Raj Vegetable
               Shop, Sector 122". Pincode/city/state survive that error; a shop name
               does not. The customer picks the building from the list instead. */
            fillEmpty(fields.pin,   d.pincode);
            fillEmpty(fields.city,  d.city);
            fillEmpty(fields.state, d.state);
            locBtn.classList.add('is-done');
            locLabel.textContent = '\u2713 Location found' + (acc ? ' (\u00b1' + acc + 'm)' : '');
            renderAddrPreview(); syncPlace();
            showNearby(lat, lon, acc);
          })
          .catch(() => {
            locBtn.classList.remove('is-busy'); locLabel.textContent = idle;
            setHint('Could not read your location — please type the address below.', true);
          });
      }, () => {
        locBtn.classList.remove('is-busy'); locLabel.textContent = idle;
        refusedHint();
        locBtn.hidden = true;
        if (fields.pin && !fields.pin.value.trim()) fields.pin.focus();
      }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
    });
  }

  /* Pincode -> city + state. Debounced, and aborts a request the next keystroke
     has already made stale, so a slow reply cannot land on a corrected pincode. */
  if (fields.pin) {
    let pinTimer, pinCtrl;
    fields.pin.addEventListener('input', () => {
      const v = fields.pin.value.replace(/\D/g, '').slice(0, 6);
      if (fields.pin.value !== v) fields.pin.value = v;
      clearTimeout(pinTimer);
      if (pinCtrl) pinCtrl.abort();
      if (v.length !== 6) return;
      pinTimer = setTimeout(() => {
        pinCtrl = new AbortController();
        fetch('/api/pincode?pin=' + v, { signal: pinCtrl.signal })
          .then(r => r.json())
          .then(d => {
            if (!d || !d.ok) { openCityState(false); return; }
            fillEmpty(fields.city,  d.city);
            fillEmpty(fields.state, d.state);
            renderAddrPreview(); syncPlace();
          })
          .catch((e) => { if (!e || e.name !== 'AbortError') openCityState(false); });
      }, 250);
    });
  }


  /* After a GPS fix, offer the buildings AROUND it instead of guessing one.
     A browser has no GPS radio: on a phone the fix fuses GPS+WiFi+cell and lands
     within ~10m, but on a laptop it is WiFi/IP trilateration and can be a kilometre
     out. The Ola cab app is accurate because it has the radio AND makes you confirm a
     map pin — this list is that confirmation step, in the form the web can offer. */
  /* GPS results live in their OWN panel, not the autocomplete dropdown.
     The dropdown closes on blur — tap anywhere else and the buildings list vanished
     with no way to get it back. These stay put until something is picked. */
  function showNearby(lat, lon, acc) {
    const panel = $('#coNearby');
    if (!panel) return;
    const far = acc > 150;
    setHint(far
      ? 'Your browser could only place you within about ' + acc + 'm, so pick your building below.'
      : 'Pick your building below, then add your flat number.');
    panel.hidden = false;
    panel.innerHTML = '<div class="co-nearby__h">Buildings near you</div><div class="co-nearby__wait">Looking\u2026</div>';
    fetch('/api/places/nearby?lat=' + lat + '&lon=' + lon + '&radius=' + (far ? 1500 : 700))
      .then(r => r.json())
      .then(d => {
        const list = (d && d.results) || [];
        if (!list.length) { panel.hidden = true; setHint('Search for your society below — start typing its name.'); searchEl && searchEl.focus(); return; }
        panel.innerHTML =
          '<div class="co-nearby__h">Buildings near you<span>nearest first</span></div>' +
          list.map((r, i) =>
            '<button type="button" class="co-nearby__item" data-i="' + i + '">' +
              '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 18s6-5.2 6-10a6 6 0 1 0-12 0c0 4.8 6 10 6 10Z"/><circle cx="10" cy="8" r="2.2"/></svg>' +
              '<span><b>' + esc(r.main) + '</b>' + (r.secondary ? '<em>' + esc(r.secondary) + '</em>' : '') + '</span>' +
              (r.distance != null ? '<i>' + (r.distance < 1000 ? r.distance + 'm' : (r.distance / 1000).toFixed(1) + 'km') + '</i>' : '') +
            '</button>').join('') +
          '<button type="button" class="co-nearby__none">None of these &mdash; let me type it</button>';
        panel.onclick = (e) => {
          if (e.target.closest('.co-nearby__none')) { panel.hidden = true; searchEl && searchEl.focus(); return; }
          const b = e.target.closest('[data-i]');
          if (!b) return;
          const r = list[Number(b.dataset.i)];
          panel.hidden = true;
          applyPlace(r);
        };
      })
      .catch(() => { panel.hidden = true; setHint('Search for your society below — start typing its name.'); });
  }

  /* ── society / building search ──────────────────────────────────────────────
     Reverse-geocode can only reach the nearest street: a phone GPS fix is 10-50m
     wide, so standing inside a society still returns the road outside it. That is
     how a named society resolves to the road outside it.
     Letting the customer NAME the place and pick it is the only reliable fix, and
     it is what every q-commerce app here does.

     Proxied through /api/places/* so the Maps key never reaches the browser, and
     biased to the GPS fix when we have one — society names repeat across dozens of
     NCR societies, so proximity is what makes the right one rank first. */
  let lastFix = null;

  /* Resolve a chosen place into the form. Used by BOTH the typed search and the
     nearby panel, so the two paths can never drift apart.
     A pick OVERWRITES, unlike the GPS and pincode paths which only fill blanks —
     the customer explicitly chose this one, so it beats any earlier guess. */
  function applyPlace(r) {
    setHint('Fetching that address…');
    fetch('/api/places/details?id=' + encodeURIComponent(r.id))
      .then(res => res.json())
      .then(d => {
        const line = (d && d.ok && d.address) || r.main;
        if (fields.addr) fields.addr.value = line;
        if (d && d.ok) {
          if (fields.pin && d.pincode)  fields.pin.value   = d.pincode;
          if (fields.city && d.city)    fields.city.value  = d.city;
          if (fields.state && d.state)  fields.state.value = d.state;
        }
        if (searchEl) searchEl.value = r.main;
        /* The tower is in the address line now, so all that is left is the flat —
           retarget the placeholder to ask for exactly that and nothing more. */
        if (fields.house) {
          fields.house.placeholder = /block|tower|phase|gate/i.test(r.main) ? 'Flat number' : 'Flat / house number';
          if (!fields.house.value.trim()) fields.house.focus();
        }
        setHint('Now add your flat number.');
        renderAddrPreview();
        /* This path writes the address fields directly instead of through fillEmpty(), so no input
           event bubbles up to the draft listener. Ask for the save explicitly — a customer who
           picks their address off the autocomplete and then leaves is exactly the one worth having. */
        draftSoon();
      })
      .catch(() => setHint('Could not fetch that address — please type it below.', true));
  }

  const searchEl  = $('#coSearch');
  const suggestEl = $('#coSuggest');
  if (searchEl && suggestEl) {
    let acTimer, acCtrl, items = [], active = -1;

    const close = () => {
      suggestEl.hidden = true; suggestEl.innerHTML = '';
      searchEl.setAttribute('aria-expanded', 'false'); items = []; active = -1;
    };
    const paint = () => {
      suggestEl.innerHTML = items.map((r, i) =>
        '<li role="option" data-i="' + i + '" class="co-suggest__item' + (i === active ? ' is-active' : '') + '">' +
          '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 18s6-5.2 6-10a6 6 0 1 0-12 0c0 4.8 6 10 6 10Z"/><circle cx="10" cy="8" r="2.2"/></svg>' +
          '<span><b>' + esc(r.main) + '</b>' + (r.secondary ? '<em>' + esc(r.secondary) + '</em>' : '') + '</span>' +
        '</li>').join('');
      suggestEl.hidden = !items.length;
      searchEl.setAttribute('aria-expanded', items.length ? 'true' : 'false');
    };

    const pick = (i) => { const r = items[i]; if (r) { searchEl.value = r.main; close(); applyPlace(r); } };

    searchEl.addEventListener('input', () => {
      const q = searchEl.value.trim();
      clearTimeout(acTimer);
      if (acCtrl) acCtrl.abort();
      if (q.length < 3) { close(); return; }
      acTimer = setTimeout(() => {
        acCtrl = new AbortController();
        const geo = lastFix ? '&lat=' + lastFix.lat + '&lon=' + lastFix.lon : '';
        fetch('/api/places/autocomplete?q=' + encodeURIComponent(q) + geo, { signal: acCtrl.signal })
          .then(r => r.json())
          .then(d => { items = (d && d.results) || []; active = -1; paint(); if (items.length) fbSearch(q); })
          .catch(err => { if (err.name !== 'AbortError') close(); });
      }, 220);
    });

    /* mousedown, not click — blur fires first on a click and would close the list
       out from under the pointer. */
    suggestEl.addEventListener('mousedown', e => {
      const li = e.target.closest('[data-i]');
      if (li) { e.preventDefault(); pick(Number(li.dataset.i)); }
    });
    searchEl.addEventListener('keydown', e => {
      if (suggestEl.hidden || !items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; paint(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; paint(); }
      else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(active); }
      else if (e.key === 'Escape') close();
    });
    searchEl.addEventListener('blur', () => setTimeout(close, 120));
  }

  /* ── page mode: open on load ──────────────────────────────────────────────
     Last statement in the module, deliberately. The checkout IS the page here,
     so there is no Buy Now to wait for — but open() reaches restoreDetails()
     and then renderAddrPreview(), which is declared far below the wiring block.
     Called from up there it throws on the temporal dead zone, and only for
     people who have checked out on this device before: an empty localStorage
     makes restoreDetails() return before it ever gets that far, which is
     exactly the sort of bug that passes every test on a clean browser. */
  if (inPage) open();

})();

