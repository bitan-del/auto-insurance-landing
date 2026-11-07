/* ═══════════════════════════════════════════════════════════
   YourHappyLife PDP replica — interactions
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const $  = (s, c) => (c || document).querySelector(s);
  const $$ = (s, c) => Array.from((c || document).querySelectorAll(s));

  /* ── Header: mobile nav ─────────────────────────────────── */
  const burger = $('.header__burger');
  const primaryNav = $('.header__primary-nav');
  if (burger && primaryNav) {
    burger.addEventListener('click', () => primaryNav.classList.toggle('is-open'));
  }

  /* ── Header: mega menu ──────────────────────────────────── */
  const megaTrigger = $('.header__primary-nav-item.has-mega');
  const mega = $('.megamenu-outline');
  if (megaTrigger && mega) {
    let hideTimer;
    const show = () => { clearTimeout(hideTimer); mega.classList.add('is-open'); };
    const hide = () => { hideTimer = setTimeout(() => mega.classList.remove('is-open'), 160); };
    megaTrigger.addEventListener('mouseenter', show);
    megaTrigger.addEventListener('mouseleave', hide);
    mega.addEventListener('mouseenter', show);
    mega.addEventListener('mouseleave', hide);

    $$('.megamenu-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        $$('.megamenu-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const key = tab.dataset.mm;
        $$('.megamenu-inside').forEach(p =>
          p.classList.toggle('active', p.dataset.mmPanel === key));
      });
    });

    $$('.mm-side li').forEach(li => {
      li.addEventListener('click', () => {
        const sibs = Array.from(li.parentElement.children);
        sibs.forEach(s => s.classList.remove('active'));
        li.classList.add('active');
      });
    });
  }

  /* ── Gallery ────────────────────────────────────────────── */
  const mainImgs = $$('#galleryMain img');
  const thumbs   = $$('#galleryThumbs button');
  thumbs.forEach((btn, i) => {
    btn.addEventListener('click', () => {
      mainImgs.forEach((im, j) => im.classList.toggle('is-active', i === j));
      thumbs.forEach((b, j) => b.classList.toggle('is-active', i === j));
    });
  });

  /* ── Description read more ──────────────────────────────── */
  const desc = $('#pdpDesc');
  const descBtn = $('#pdpDescBtn');
  if (desc && descBtn) {
    descBtn.addEventListener('click', () => {
      const open = desc.classList.toggle('is-expanded');
      descBtn.textContent = open ? 'Read less' : 'Read more';
    });
  }

  /* ── Product tabs ───────────────────────────────────────── */
  const tabBtns  = $$('.tab-btn');
  const tabPanes = $$('.tab-pane');
  const tabMore  = $('#tabReadMore');

  const syncTabMore = () => {
    const pane = $('.tab-pane.show .tab-pane-inner');
    if (!pane || !tabMore) return;
    const overflowing = pane.scrollHeight > pane.clientHeight + 2;
    tabMore.style.display =
      (overflowing || pane.classList.contains('is-expanded')) ? '' : 'none';
  };

  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.tab;
      tabBtns.forEach(b => b.classList.toggle('active', b === btn));
      tabPanes.forEach(p => p.classList.toggle('show', p.dataset.pane === key));
      $$('.tab-pane-inner').forEach(i => i.classList.remove('is-expanded'));
      if (tabMore) tabMore.textContent = 'Read more';
      syncTabMore();
    });
  });

  if (tabMore) {
    tabMore.addEventListener('click', () => {
      const pane = $('.tab-pane.show .tab-pane-inner');
      if (!pane) return;
      const open = pane.classList.toggle('is-expanded');
      tabMore.textContent = open ? 'Read less' : 'Read more';
    });
  }
  syncTabMore();

  /* ── Variant picker ─────────────────────────────────────── */
  const packInputs   = $$('input[name="pack"]');
  const offerPrice   = $('#offerPrice');
  const stickyPrice  = $('#stickyPrice');
  const stickyCompare= $('#stickyCompare');
  const stickyOff    = $('#stickyOff');
  const buyNowPrice  = $('#buyNowPrice');
  const stickyBuyPrice = $('#stickyBuyPrice');
  const stickyBuyOff = $('#stickyBuyOff');
  const inr = n => '₹ ' + Number(n).toLocaleString('en-IN');
  const num = n => Number(n).toLocaleString('en-IN');

  const applyPack = input => {
    $$('.block-swatch').forEach(l => l.classList.remove('is-selected'));
    const label = document.querySelector('label[for="' + input.id + '"]');
    if (label) label.classList.add('is-selected');

    const price = Number(input.dataset.price), compare = Number(input.dataset.compare);
    const offText = (compare > price)
      ? Math.round((compare - price) / compare * 100) + '% OFF' : '';

    if (offerPrice)      offerPrice.textContent = input.dataset.final;
    if (stickyPrice)     stickyPrice.textContent = inr(input.dataset.price);
    if (stickyCompare)   stickyCompare.textContent = inr(input.dataset.compare);
    if (stickyOff)       stickyOff.textContent = offText;
    if (buyNowPrice)     buyNowPrice.textContent = num(input.dataset.final);
    if (stickyBuyPrice)  stickyBuyPrice.textContent = num(input.dataset.price);
    if (stickyBuyOff)    stickyBuyOff.textContent = offText;
  };

  packInputs.forEach(input => {
    input.addEventListener('change', () => { if (input.checked) applyPack(input); });
  });
  const checked = packInputs.find(i => i.checked);
  if (checked) applyPack(checked);

  /* ── Pincode checker ────────────────────────────────────── */
  const pcInput = $('#pcInput');
  const pcBtn   = $('#pcBtn');
  const pcMsg   = $('#pcMessage');

  /* Real serviceability, against the same endpoints the AshwaGold order form uses.
     This used to be a demo: it derived the delivery window from the LAST DIGIT of
     the pincode (`2 + (last % 4)`) and printed it as fact, and #pcMessage shipped
     reading "Detecting your location..." with nothing behind it. Both are now real
     — /api/pincode (India Post) confirms the pincode, and the GPS detect the copy
     promised is wired to /api/reverse-geocode. */
  let pcCtrl;
  const pcSet = (msg, cls) => {
    if (!pcMsg) return;
    pcMsg.textContent = msg;
    pcMsg.classList.remove('is-ok', 'is-err', 'is-detecting');
    if (cls) pcMsg.classList.add(cls);
  };

  const checkPin = () => {
    if (!pcInput || !pcMsg) return;
    const v = pcInput.value.trim();
    if (!/^\d{6}$/.test(v)) { pcSet('Please enter a valid 6-digit pincode.', 'is-err'); return; }
    if (pcCtrl) pcCtrl.abort();
    pcCtrl = new AbortController();
    pcSet('Checking ' + v + '…', 'is-detecting');
    fetch('/api/pincode?pin=' + v, { signal: pcCtrl.signal })
      .then(r => r.json())
      .then(d => {
        if (d && d.ok && d.city) {
          // Flat 1–2 day promise on every serviceable pincode, per the owner. It is a
          // stated commitment, not a courier estimate — nothing here queries an SLA.
          pcSet('Delivers to ' + d.city + (d.state ? ', ' + d.state : '') + ' · Arrives in 1–2 days · Cash on Delivery available', 'is-ok');
        } else {
          /* India Post's free API has real gaps — 201316 is a live Noida pincode it
             returns "No records found" for. We ship pan-India, so an unconfirmed
             pincode is NOT a rejection and must not be styled like one. Neutral tone,
             neutral colour, and still a delivery promise. */
          pcSet('Delivers across India · Arrives in 1–2 days · Cash on Delivery available', 'is-ok');
        }
      })
      .catch(err => { if (err.name !== 'AbortError') pcSet('Delivers across India · Cash on Delivery available', 'is-ok'); });
  };

  if (pcBtn) pcBtn.addEventListener('click', checkPin);
  if (pcInput) {
    pcInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); checkPin(); } });
    pcInput.addEventListener('input', () => {
      pcInput.value = pcInput.value.replace(/\D/g, '').slice(0, 6);
      if (pcInput.value.length === 6) checkPin();
    });
  }

  /* The "Detecting your location…" line now actually detects — but only if the
     browser already holds a granted geolocation permission. We never trigger the
     permission prompt from a page load; on the AshwaGold form that surprise popup
     was a measured mobile drop-off, and it is worse unprompted. */
  if (pcMsg && pcInput && navigator.permissions && navigator.geolocation) {
    pcSet('Enter your pincode to check delivery', '');
    navigator.permissions.query({ name: 'geolocation' })
      .then(st => {
        if (st.state !== 'granted') return;
        pcSet('Detecting your location…', 'is-detecting');
        navigator.geolocation.getCurrentPosition(
          pos => fetch('/api/reverse-geocode?lat=' + pos.coords.latitude + '&lon=' + pos.coords.longitude)
            .then(r => r.json())
            .then(d => {
              if (!d || !d.ok || !d.pincode) { pcSet('Enter your pincode to check delivery', ''); return; }
              pcInput.value = d.pincode;
              checkPin();
            })
            .catch(() => pcSet('Enter your pincode to check delivery', '')),
          () => pcSet('Enter your pincode to check delivery', ''),
          { timeout: 8000, maximumAge: 300000 }
        );
      })
      .catch(() => pcSet('Enter your pincode to check delivery', ''));
  } else if (pcMsg) {
    pcSet('Enter your pincode to check delivery', '');
  }

  /* ── Performance swiper ─────────────────────────────────── */
  const perWrapper = $('.per-wrapper');
  const perSlides  = $$('.per-slide');
  const perDots    = $('#perDots');
  if (perWrapper && perSlides.length && perDots) {
    let idx = 0;
    perSlides.forEach((_, i) => {
      const d = document.createElement('button');
      d.setAttribute('aria-label', 'Slide ' + (i + 1));
      if (i === 0) d.classList.add('active');
      d.addEventListener('click', () => go(i));
      perDots.appendChild(d);
    });
    const dots = Array.from(perDots.children);
    function go(i) {
      idx = (i + perSlides.length) % perSlides.length;
      perSlides.forEach(s => { s.style.transform = 'translateX(' + (-100 * idx) + '%)'; });
      dots.forEach((d, j) => d.classList.toggle('active', j === idx));
    }
    let timer = setInterval(() => go(idx + 1), 4500);
    perWrapper.addEventListener('mouseenter', () => clearInterval(timer));
    perWrapper.addEventListener('mouseleave', () => { timer = setInterval(() => go(idx + 1), 4500); });
  }



  /* ── "What's inside" ingredient cards ───────────────────── */
  /* The detail panel slides up over the card and covers the + button,
     so the whole card toggles it back closed. One open at a time. */
  $$('.whs-slier-content').forEach(card => {
    const panel = $('.grices', card);
    const btn = $('.toggle-block', card);
    if (!panel) return;

    const setOpen = open => {
      panel.classList.toggle('active', open);
      if (btn) btn.setAttribute('aria-expanded', String(open));
    };

    card.addEventListener('click', () => {
      const willOpen = !panel.classList.contains('active');
      $$('.whs-slier-content').forEach(other => {
        const p = $('.grices', other);
        const b = $('.toggle-block', other);
        if (p) p.classList.remove('active');
        if (b) b.setAttribute('aria-expanded', 'false');
      });
      setOpen(willOpen);
    });

    if (btn) {
      btn.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); card.click(); }
      });
    }
  });

  /* ── FAQ accordion ──────────────────────────────────────── */
  $$('.fasq').forEach(item => {
    const head = $('.faq-block.is-title', item);
    if (!head) return;
    head.addEventListener('click', () => {
      const open = item.classList.contains('is-open');
      $$('.fasq').forEach(f => f.classList.remove('is-open'));
      if (!open) item.classList.add('is-open');
    });
  });

  /* ── Sticky buy bar ─────────────────────────────────────── */
  const bar = $('#stickyBar');
  const buyBox = $('.product-info');
  if (bar && buyBox && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      entries => entries.forEach(e => bar.classList.toggle('is-visible', !e.isIntersecting)),
      { rootMargin: '-120px 0px 0px 0px' }
    );
    io.observe(buyBox);
  }

  /* Add-to-cart was removed from the page — Buy Now is the only path,
     and quantities are chosen inside the checkout modal. */


  /* ── ported chrome: nav ─────────────────────────────────────
     Behaviours that came with the AshwaGold header and footer. */

  /* .nav goes solid once the page scrolls under it (light.html/app.js). */
  const navEl = $('#nav');
  if (navEl) {
    const onScroll = () => navEl.classList.toggle('is-stuck', window.scrollY > 8);
    addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  /* The nav CTA opens the same checkout as every other Buy Now. */
  $$('[data-buy]').forEach(b => b.addEventListener('click', () => {
    const buy = $('#buyNow') || $$('button,a').find(e => /buy now/i.test(e.textContent));
    if (buy) buy.click();
  }));

  /* Smooth-scroll the nav and footer anchors past the sticky header. */
  $$('a[href^="#"]').forEach(a => a.addEventListener('click', e => {
    const id = a.getAttribute('href');
    if (!id || id === '#') return;
    const t = document.querySelector(id);
    if (!t) return;
    e.preventDefault();
    const off = (navEl ? navEl.offsetHeight : 0) + 12;
    scrollTo({ top: t.getBoundingClientRect().top + scrollY - off, behavior: 'smooth' });
  }));

  /* ── Insights tracker (8 Sep 2026, owner: "please add the glutathione page") ─────────────
     The same /api/track ping the AshwaGold pages send, so this page appears in the Insights
     page picker with its visitors, scroll depth and checkout steps. Same nh_sid as checkout.js,
     so a half-filled form and its visit line up. */
  (function track() {
    let sid = '';
    try {
      sid = localStorage.getItem('nh_sid');
      if (!sid) { sid = 'nh_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem('nh_sid', sid); }
    } catch (e) { sid = 'nh_' + Date.now().toString(36); }
    const qs = new URLSearchParams(location.search);
    const utm = {};
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'msclkid'].forEach(k => { utm[k] = qs.get(k) || ''; });
    let maxScroll = 0, maxStep = 0, last = '';
    const send = (event, beacon) => {
      const body = JSON.stringify(Object.assign({
        sessionId: sid, event, step: maxStep, scroll: maxScroll, page: (window.NH_PAGE || '/Glutathione'),
        referrer: document.referrer || '', ua: navigator.userAgent,
      }, utm));
      if (body === last && event === 'ping') return;
      last = body;
      try {
        if (beacon && navigator.sendBeacon) navigator.sendBeacon('/api/track', new Blob([body], { type: 'application/json' }));
        else fetch('/api/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
      } catch (e) { /* ignore */ }
    };
    const onScroll = () => {
      const h = document.documentElement;
      const d = h.scrollHeight - h.clientHeight;
      const p = d > 0 ? Math.round(((h.scrollTop || window.pageYOffset || 0) / d) * 100) : 100;
      if (p > maxScroll) maxScroll = Math.min(100, p);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.nhTrackStep = (n) => { if (n > maxStep) { maxStep = n; send('step'); } };   // checkout.js reports its steps here
    send('view');
    setTimeout(() => send('ping'), 10000);
    setInterval(() => { if (document.visibilityState === 'visible') send('ping'); }, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') send('leave', true); });
    window.addEventListener('pagehide', () => send('leave', true));
  })();

  /* Footer copyright year. */
  const yr = $('#year');
  if (yr) yr.textContent = new Date().getFullYear();

})();
