'use strict';
const { Router } = require('express');
const { unavailability, unavailableMessage } = require('../availability');
const { isDeviceOnline } = require('../mqttClient');
const { getActiveItems, getCategories } = require('../itemStore');
const { isTestOn, getDevice } = require('../deviceStore');
const { getSettings } = require('../settingsStore');
const { getSuggestionStats } = require('../orderStore');
const { recordStepShown, startVisit } = require('../suggestionLog');

const router = Router();

const STORE_NAME = () => process.env.STORE_NAME || process.env.ITEM_NAME || 'Onigiri Fridge';
const STORE_LOGO_URL = () => process.env.STORE_LOGO_URL || null;

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// A value as a JavaScript literal for an inline <script>. JSON.stringify
// alone isn't enough: the device id comes straight from the URL, and a
// "</script>" inside it would end the script early and let the rest run as
// HTML. Escaping <, > and & (and the two line separators old engines choke
// on) keeps it one string.
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Splits items into the buy page's sections: one per category in admin
// order, then uncategorized items last under "Other". Empty sections are
// dropped. `name` is null when nothing is categorized, so a store that
// doesn't use categories gets one plain list with no heading.
function groupIntoSections(items, categories) {
  const sections = new Map(categories.map((c) => [c.id, { name: c.name, items: [] }]));
  const other = { name: 'Other', items: [] };
  for (const it of items) (sections.get(it.category_id) ?? other).items.push(it);
  const nonEmpty = [...sections.values(), other].filter((s) => s.items.length > 0);
  if (nonEmpty.length === 1 && nonEmpty[0] === other) other.name = null;
  return nonEmpty;
}

// Most bought-together partners sent per item. The step shows 3 at most,
// and every pair would make the page grow with the square of the menu.
const MAX_PARTNERS = 10;
// How long the menu waits for suggestions before going without them.
const SUGGEST_TIMEOUT_MS = 1500;

// What the "Forgot something?" step can suggest, for the page's script to
// pick from once it knows the cart. null when there's nothing it could
// ever suggest (every section off, no pairs, no picked category with items
// on the menu), so Pay goes straight to payment.
//   together: item id → { other item id: orders that had both }
//   sections: one per category picked in the admin panel, in menu order,
//             { title, items: ids of its items, best sellers first }
//   holdout:  whether the holdout test is on, so a visit about to see the
//             step for the first time has the server start it, in a group
//             (see suggestionLog.js). Never in test mode, whose visits
//             don't count.
// Only items on the menu are included; the script leaves out sold-out
// ones and anything already in the cart.
async function suggestionData(items, categories, test) {
  const { suggestions } = await getSettings();
  const picked = categories.filter((c) => suggestions.categories.includes(c.id));
  if (!suggestions.together && !picked.length) return null;

  // Every fridge's sales: the catalog is shared, so they're all this menu's.
  const { sold, pairs } = await getSuggestionStats();
  const onMenu = new Set(items.map((it) => it.id));

  // Sold-out partners are left out before each item's list is cut down, so
  // they can't crowd out ones the step could offer.
  const inStock = new Set(items.filter((it) => it.stock > 0).map((it) => it.id));

  const together = {};
  if (suggestions.together) {
    for (const { a, b, orders } of pairs) {
      if (!onMenu.has(a) || !onMenu.has(b)) continue;
      if (inStock.has(b)) (together[a] ??= {})[b] = orders;
      if (inStock.has(a)) (together[b] ??= {})[a] = orders;
    }
    for (const id of Object.keys(together)) {
      together[id] = Object.fromEntries(
        Object.entries(together[id]).sort((x, y) => y[1] - x[1]).slice(0, MAX_PARTNERS)
      );
    }
  }

  // sort is stable, so items that sold the same keep their menu order.
  const sections = picked.map((c) => ({
    title: `Popular ${c.name}`,
    items: items.filter((it) => it.category_id === c.id)
      .sort((x, y) => (sold[y.id] || 0) - (sold[x.id] || 0))
      .map((it) => it.id),
  })).filter((s) => s.items.length > 0);

  if (!Object.keys(together).length && !sections.length) return null;
  return { together, sections, holdout: suggestions.holdout && !test };
}

// promise's value, or onTimeout()'s if it takes longer than ms.
function withTimeout(promise, ms, onTimeout) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The "back shortly" page, shown instead of the menu while the fridge can't
// take an order (see availability.js). Its script checks /status every 10s
// and reloads once that changes, so a customer can just wait on it.
function unavailableHtml(down) {
  const offline = down.reason === 'offline';
  return `<div class="unavail" data-reason="${down.reason}" data-note="${escapeHtml(down.note || '')}">
      <h2 class="unavail-title">${offline ? 'Unavailable right now' : '🔧 Back shortly'}</h2>
      <p class="unavail-text">${escapeHtml(unavailableMessage(down))}</p>
      ${down.note ? `<p class="unavail-note">${escapeHtml(down.note)}</p>` : ''}
      <p class="unavail-sub">This page refreshes by itself when the fridge is ready.</p>
    </div>`;
}

// GET /buy/:device_id/status
// Whether the fridge can take an order now: { available, connected } or
// { available: false, reason, note, connected }. The menu and "back shortly"
// pages poll it to switch between each other. connected is whether the
// fridge itself is reachable, which a paused fridge still is: the thank-you
// page uses it to warn that a paid unlock may not get through.
router.get('/:device_id/status', (req, res) => {
  const { device_id } = req.params;
  const down = unavailability(device_id);
  const connected = isDeviceOnline(device_id);
  res.set('Cache-Control', 'no-store');
  res.json(down ? { available: false, reason: down.reason, note: down.note ?? null, connected } : { available: true, connected });
});

// GET /buy/:device_id/stock
// { stock: { item id: units left } } for every item on the menu, capped at
// 10 like the page's steppers. The "Forgot something?" step checks it just
// before it opens, so it never suggests something that sold out or came off
// the menu after the page loaded. The catalog is shared, so every fridge
// gets the same answer.
router.get('/:device_id/stock', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const items = await getActiveItems();
    res.json({ stock: Object.fromEntries(items.map((it) => [it.id, Math.max(0, Math.min(10, it.stock))])) });
  } catch (err) {
    console.error('[BUY] Stock check failed:', err.message);
    res.status(500).json({ error: 'Could not check stock' });
  }
});

// POST /buy/:device_id/suggestions-shown
// { visit, shown: [{ item_id, together }] }: the "Forgot something?" step
// just opened, listing these items; for Insights (see suggestionLog.js). A
// test-mode visit is marked as one, like a test order.
router.post('/:device_id/suggestions-shown', async (req, res) => {
  const { device_id } = req.params;
  const { visit, shown } = req.body || {};
  if (!getDevice(device_id)) return res.status(404).end();
  const ok = await recordStepShown({ visit_id: visit, device_id, sandbox: isTestOn(device_id), shown });
  res.status(ok ? 204 : 400).end();
});

// POST /buy/:device_id/suggestions-visit
// { shown: [{ item_id, together }] }: a visit is about to see the step for
// the first time while the holdout test is on. Starts the visit, in the test's group drawn here if the test is
// still on (and the fridge isn't in test mode), and answers { visit, arm }:
// 'held' skips the step, 'shown' or null sees it. 503 when it can't be
// recorded now, and the page goes on outside the test.
router.post('/:device_id/suggestions-visit', async (req, res) => {
  const { device_id } = req.params;
  const { shown } = req.body || {};
  if (!getDevice(device_id)) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  const sandbox = isTestOn(device_id);
  let test = false;
  try {
    test = !sandbox && (await getSettings()).suggestions.holdout;
  } catch (err) {
    console.error('[BUY] Settings read failed:', err.message);
    return res.status(503).end();
  }
  const started = await startVisit({ device_id, sandbox, shown, test });
  if (!started) return res.status(503).end();
  if (started.error) return res.status(400).json({ error: started.error });
  res.json(started);
});

// GET /buy/:device_id
// Customer scans QR code → lands here.
// If the fridge can take an order: show the cart — each item gets its own
// qty stepper, so a customer can buy several different items in one purchase.
// If not (offline, restarting, updating, sales paused): the "back shortly"
// page, which reloads itself once the fridge is ready.
router.get('/:device_id', async (req, res) => {
  const { device_id } = req.params;
  const down          = unavailability(device_id);
  const test          = isTestOn(device_id);
  const [items, categories] = !down ? await Promise.all([getActiveItems(), getCategories()]) : [[], []];
  // Suggestions are extra: if they fail or are slow, the menu goes ahead
  // without them.
  const suggest = items.length
    ? await withTimeout(
        suggestionData(items, categories, test).catch((err) => {
          console.error('[BUY] Suggestions failed:', err.message);
          return null;
        }),
        SUGGEST_TIMEOUT_MS,
        () => {
          console.log(`[BUY] Suggestions took over ${SUGGEST_TIMEOUT_MS}ms; menu sent without them`);
          return null;
        }
      )
    : null;

  let bodyHtml;
  if (down) {
    bodyHtml = unavailableHtml(down);
  } else if (items.length === 0) {
    bodyHtml = `<p class="hint offline">Nothing available to buy right now.<br>Please check back later.</p>`;
  } else {
    const itemRowHtml = (it) => {
      const soldOut = it.stock <= 0;
      const maxQty  = Math.min(10, it.stock);
      return `<div class="item-row${soldOut ? ' soldout' : ''}" data-id="${it.id}" data-price="${it.price_cents}" data-max="${maxQty}">
        <div class="item-row-info">
          <div class="item-row-name">${escapeHtml(it.name)}</div>
          <div class="item-row-price">$${(it.price_cents / 100).toFixed(2)} each</div>
        </div>
        ${soldOut
          ? '<span class="item-option-badge">Sold out</span>'
          : `<div class="item-row-qty">
               <button class="qty-btn small" data-action="down" data-id="${it.id}">−</button>
               <span class="qty-num small" data-qty-for="${it.id}">0</span>
               <button class="qty-btn small" data-action="up" data-id="${it.id}">+</button>
             </div>`
        }
      </div>`;
    };

    const sections = groupIntoSections(items, categories);
    const sectionsHtml = sections.map((s, i) => `<section class="menu-section" id="section-${i}">
        ${s.name ? `<h2 class="section-heading">${escapeHtml(s.name)}</h2>` : ''}
        <div class="item-list">${s.items.map(itemRowHtml).join('')}</div>
      </section>`).join('');
    // Jump links, only worth showing once there's more than one section.
    const navHtml = sections.length > 1
      ? `<nav class="section-nav">${sections.map((s, i) =>
          `<a class="section-chip" href="#section-${i}">${escapeHtml(s.name)}</a>`).join('')}</nav>`
      : '';

    bodyHtml = `
      ${navHtml}
      <div class="menu">${sectionsHtml}</div>
      <p class="hint">Tap + to add items — fridge unlocks instantly</p>
      ${suggest ? `<div class="suggest" id="suggest">
        <button class="back-link" id="suggestBack">‹ Back to menu</button>
        <h2 class="suggest-title" id="suggestTitle" tabindex="-1">Forgot something?</h2>
        <p class="suggest-sub">Tap + to add, or go ahead and pay.</p>
        <p class="suggest-cart" id="suggestCart"></p>
        <div class="suggest-list" id="suggestList"></div>
      </div>` : ''}
      <div class="checkout-bar">
        <div class="checkout-row">
          <div class="cart-total">
            <span class="cart-total-label">Total</span>
            <span id="totalPrice">$0.00</span>
          </div>
          <button class="pay-btn" id="payBtn" disabled>Pay</button>
        </div>
        <p class="error" id="errMsg"></p>
      </div>`;
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(STORE_NAME())} — Buy Now</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #f4f4ef;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100dvh;
      padding: 1.5rem;
    }
    .card {
      background: #fff;
      border-radius: 20px;
      padding: 2.5rem 2rem;
      max-width: 340px;
      width: 100%;
      text-align: center;
      box-shadow: 0 4px 24px rgba(0,0,0,0.07);
    }
    .emoji  { font-size: 3rem; line-height: 1; margin-bottom: 0.75rem; }
    .logo   { max-width: 100%; max-height: 6rem; margin-bottom: 0.75rem; }
    h1      { font-size: 1.4rem; font-weight: 700; margin-bottom: 0.25rem; }
    .section-nav {
      position: sticky;
      top: 0;
      z-index: 1;
      display: flex;
      gap: 0.4rem;
      overflow-x: auto;
      scrollbar-width: none;
      /* Bleed to the card's edges so rows scrolling under it are fully hidden. */
      margin: 1rem -2rem 0;
      padding: 0.6rem 2rem;
      background: #fff;
      border-bottom: 1px solid #f0f0f0;
    }
    .section-nav::-webkit-scrollbar { display: none; }
    .section-chip {
      flex-shrink: 0;
      padding: 0.4rem 0.8rem;
      border-radius: 999px;
      background: #f0f0f0;
      color: #111;
      font-size: 0.85rem;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
    }
    .menu, .suggest-list { display: flex; flex-direction: column; gap: 1.25rem; margin: 1.25rem 0; text-align: left; }
    /* "Forgot something?": after Pay, the card swaps the menu for a few
       suggestions. The checkout bar stays, so Pay from here goes ahead. */
    .suggest { display: none; text-align: left; margin-top: 1rem; }
    .card.suggesting .suggest { display: block; }
    .card.suggesting .section-nav,
    .card.suggesting .menu,
    .card.suggesting .menu + .hint { display: none; }
    .back-link {
      background: none; border: none; padding: 0.25rem 0; margin-bottom: 0.75rem;
      color: #555; font: inherit; font-size: 0.9rem; font-weight: 600; cursor: pointer;
    }
    .suggest-title { font-size: 1.15rem; font-weight: 700; outline: none; }
    .suggest-sub { font-size: 0.85rem; color: #777; margin-top: 0.25rem; }
    /* What's in the cart already: the step lists only suggestions, and
       without this the total would count items the customer can't see. */
    .suggest-cart {
      margin-top: 0.75rem;
      padding: 0.55rem 0.75rem;
      border-radius: 10px;
      background: #f4f4ef;
      font-size: 0.85rem;
      color: #444;
      overflow-wrap: anywhere;
    }
    .suggest-cart strong { color: #111; }
    .suggest-list { margin-bottom: 1rem; }
    /* "Customers also bought" (items often bought with what's in the cart)
       stands out from the best sellers: a yellow box, star in the corner.
       The box reaches into the card's margin, so its rows are as wide as
       the other sections' and their steppers line up. */
    .suggest-featured {
      position: relative;
      background: #fff8d9;
      border: 1.5px solid #f2c230;
      border-radius: 14px;
      margin: 0 -0.75rem;
      padding: 0.85rem calc(0.75rem - 1.5px) calc(0.75rem - 1.5px);
    }
    .suggest-featured .section-heading { color: #7a5600; padding-right: 1.25rem; }
    .suggest-featured .item-row { background: #fff; border-color: #f0d98a; }
    .star-badge {
      position: absolute;
      top: -0.75rem;
      right: -0.6rem;
      width: 1.9rem;
      height: 1.9rem;
      border-radius: 50%;
      background: #f5b400;
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 1.05rem;
      line-height: 1;
      box-shadow: 0 2px 6px rgba(160, 110, 0, 0.35);
      transform: rotate(-12deg);
    }
    .menu-section { scroll-margin-top: 4rem; }
    .section-heading {
      font-size: 0.78rem;
      font-weight: 700;
      color: #777;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-bottom: 0.5rem;
      overflow-wrap: anywhere;
    }
    .item-list { display: flex; flex-direction: column; gap: 0.5rem; }
    .item-row {
      border: 1.5px solid #e0e0e0;
      border-radius: 12px;
      padding: 0.65rem 0.85rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .item-row.soldout { opacity: 0.5; }
    /* min-width lets a long one-word name wrap instead of pushing the
       stepper out of the card on a narrow phone. */
    .item-row-info  { min-width: 0; }
    .item-row-name  { font-weight: 600; font-size: 0.95rem; overflow-wrap: anywhere; }
    .item-row-price { font-size: 0.82rem; color: #666; margin-top: 0.1rem; }
    .item-option-badge { font-size: 0.72rem; color: #c00; font-weight: 700; text-transform: uppercase; white-space: nowrap; }
    .item-row-qty { display: flex; align-items: center; gap: 0.5rem; flex-shrink: 0; }
    .qty-btn {
      background: #f0f0f0;
      color: #111;
      border: none;
      border-radius: 50%;
      width: 2.25rem;
      height: 2.25rem;
      font-size: 1.25rem;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      transition: background 0.15s;
    }
    .qty-btn.small { width: 1.8rem; height: 1.8rem; font-size: 1rem; }
    .qty-btn:hover:not(:disabled) { background: #e0e0e0; }
    .qty-btn:disabled { color: #bbb; cursor: not-allowed; }
    .qty-num { font-size: 1.5rem; font-weight: 700; min-width: 2rem; text-align: center; }
    .qty-num.small { font-size: 1.05rem; min-width: 1.3rem; }
    /* Stays pinned to the bottom of the screen while the menu scrolls, so the
       total and Pay button are always in reach however long the list is. */
    .checkout-bar {
      position: sticky;
      bottom: 0;
      z-index: 1;
      /* Bleed to the card's edges, like .section-nav. */
      margin: 0 -2rem;
      padding: 0.75rem 2rem;
      background: #fff;
      border-top: 1px solid #f0f0f0;
    }
    .checkout-row { display: flex; align-items: center; gap: 1rem; }
    .cart-total { display: flex; flex-direction: column; align-items: flex-start; text-align: left; }
    .cart-total-label { font-size: 0.72rem; font-weight: 700; color: #777; text-transform: uppercase; letter-spacing: 0.05em; }
    #totalPrice { font-size: 1.25rem; font-weight: 700; }
    .hint   { font-size: 0.85rem; color: #777; margin-bottom: 1.5rem; line-height: 1.4; }
    .menu + .hint { margin-bottom: 1rem; }
    .hint.offline { color: #c00; }
    .unavail { padding: 0.25rem 0 0.5rem; }
    .unavail-title { font-size: 1.15rem; font-weight: 700; margin-bottom: 0.6rem; }
    .unavail-text { font-size: 0.95rem; color: #444; line-height: 1.45; }
    .unavail-note {
      margin-top: 0.9rem; background: #f6f6f1; border-radius: 10px;
      padding: 0.7rem 0.85rem; font-size: 0.95rem; line-height: 1.4; overflow-wrap: anywhere;
    }
    .unavail-sub { margin-top: 1.1rem; font-size: 0.8rem; color: #888; line-height: 1.4; }
    button.pay-btn {
      background: #111;
      color: #fff;
      border: none;
      border-radius: 12px;
      padding: 1rem;
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      flex: 1;
      transition: opacity 0.15s;
    }
    button.pay-btn:hover:not(:disabled) { opacity: 0.8; }
    button.pay-btn:disabled { background: #bbb; cursor: not-allowed; opacity: 1; }
    .error { color: #c00; font-size: 0.85rem; margin-top: 0.5rem; }
    .error:empty { display: none; }
    .test-banner {
      background: #fff4d6;
      color: #6b4e00;
      border-radius: 10px;
      padding: 0.6rem 0.8rem;
      font-size: 0.85rem;
      line-height: 1.4;
      margin-bottom: 1rem;
    }
  </style>
</head>
<body>
  <div class="card">
    ${test && !down ? `<p class="test-banner"><strong>Test mode.</strong> Payments aren't real right now; only Square test cards work.</p>` : ''}
    ${STORE_LOGO_URL()
      ? `<img class="logo" src="${escapeHtml(STORE_LOGO_URL())}" alt="${escapeHtml(STORE_NAME())}">`
      : `<div class="emoji">🍙</div>`}
    <h1>${escapeHtml(STORE_NAME())}</h1>
    ${bodyHtml}
  </div>

  ${down ? `<script>
    (function() {
      var el    = document.querySelector('.unavail');
      var shown = el.getAttribute('data-reason') + '|' + el.getAttribute('data-note');
      function check() {
        fetch('/buy/' + encodeURIComponent(${scriptJson(device_id)}) + '/status', { cache: 'no-store' })
          .then(function(r) { return r.json(); })
          .then(function(s) {
            var now = s.available ? 'available' : s.reason + '|' + (s.note || '');
            if (now !== shown) window.location.reload();
          })
          .catch(function() { /* network blip: try again next time */ });
      }
      setInterval(check, 10000);
      document.addEventListener('visibilitychange', function() { if (!document.hidden) check(); });

      // Back from Square to find the fridge unavailable: free up the order
      // they started, as the menu page would, so it doesn't hold things up
      // until the timeout sweep once the fridge is back.
      window.addEventListener('pageshow', function() {
        var key = 'onigiri_checkout_pending_' + ${scriptJson(device_id)};
        var pendingOrder;
        try { pendingOrder = sessionStorage.getItem(key); } catch (e) { return; }
        if (!pendingOrder) return;
        sessionStorage.removeItem(key);
        fetch('/api/checkout/cancel', {
          method:    'POST',
          headers:   { 'Content-Type': 'application/json' },
          body:      JSON.stringify({ device_id: ${scriptJson(device_id)}, order_id: pendingOrder }),
          keepalive: true,
        }).catch(function() { /* best effort: timeout sweep is the fallback */ });
      });
    })();
  </script>` : ''}
  ${!down && items.length ? `<script>
    var DEVICE_ID    = ${scriptJson(device_id)};
    var CART_KEY     = 'onigiri_cart_' + DEVICE_ID;
    var PENDING_KEY  = 'onigiri_checkout_pending_' + DEVICE_ID;   // holds the order id
    var TEST_MODE    = ${test};
    var cart = {}; // item_id -> { price, maxQty, qty }

    var rows    = Array.prototype.slice.call(document.querySelectorAll('.item-row'));
    var totalEl = document.getElementById('totalPrice');
    var payBtn  = document.getElementById('payBtn');
    var errMsg  = document.getElementById('errMsg');

    rows.forEach(function(row) {
      var id = row.getAttribute('data-id');
      cart[id] = {
        price:  parseInt(row.getAttribute('data-price'), 10),
        maxQty: parseInt(row.getAttribute('data-max'), 10),
        qty:    0,
      };
    });

    // Restore quantities from a previous visit — e.g. the customer went to
    // Square checkout, then came back to add something they forgot.
    (function restoreCart() {
      var saved;
      try { saved = JSON.parse(sessionStorage.getItem(CART_KEY) || '{}'); } catch (e) { saved = {}; }
      Object.keys(saved).forEach(function(id) {
        if (!cart[id]) return;
        cart[id].qty = Math.max(0, Math.min(cart[id].maxQty, saved[id] || 0));
        var qtyEl = document.querySelector('[data-qty-for="' + id + '"]');
        if (qtyEl) qtyEl.textContent = cart[id].qty;
      });
    })();

    // Keep checking the fridge can still take an order: it could drop off,
    // restart or be paused while the customer is choosing. If not, reload,
    // which shows the "back shortly" page; the cart is saved, so it's still
    // there when the menu comes back. Not while a checkout is starting: its
    // answer decides then.
    var checkingOut = false;
    // While Pay is checking stock for the "Forgot something?" step.
    var checkingStock = false;
    function checkAvailable() {
      if (checkingOut || document.hidden) return;
      fetch('/buy/' + encodeURIComponent(DEVICE_ID) + '/status', { cache: 'no-store' })
        .then(function(r) { return r.json(); })
        .then(function(s) { if (!s.available && !checkingOut) window.location.reload(); })
        .catch(function() { /* network blip: try again next time */ });
    }
    setInterval(checkAvailable, 15000);
    document.addEventListener('visibilitychange', function() { if (!document.hidden) checkAvailable(); });
    // Back from Square (page restored from the browser's cache): the checkout
    // that was starting is over, so Pay works again and availability is
    // checked again. Pay is reset here as well as where the pending order
    // is freed (below), since that needs storage, which a browser can refuse.
    window.addEventListener('pageshow', function(e) {
      if (!e.persisted) return;
      checkingOut = false;
      recompute();
      checkAvailable();
    });

    function saveCart() {
      var toSave = {};
      Object.keys(cart).forEach(function(id) { toSave[id] = cart[id].qty; });
      try { sessionStorage.setItem(CART_KEY, JSON.stringify(toSave)); } catch (e) { /* storage unavailable */ }
    }

    // Back to this page as it was left, after paying: the thank-you page has
    // emptied the saved cart, so this page's copy is emptied too. Back from
    // Square without paying finds the cart still saved, and keeps it.
    window.addEventListener('pageshow', function(e) {
      if (!e.persisted) return;
      var saved;
      try { saved = sessionStorage.getItem(CART_KEY); } catch (err) { return; }
      if (saved !== null) return;
      Object.keys(cart).forEach(function(id) { cart[id].qty = 0; });
      document.querySelectorAll('[data-qty-for]').forEach(function(el) { el.textContent = '0'; });
      recompute();
    });

    // Runs on every page view, including a browser back-navigation restored
    // from bfcache (which doesn't re-run the script above). If we left for
    // Square checkout and are now back, free up the pending order right
    // away instead of leaving the customer stuck until the timeout sweep.
    window.addEventListener('pageshow', function() {
      var pendingOrder;
      try { pendingOrder = sessionStorage.getItem(PENDING_KEY); } catch (e) { return; }
      if (!pendingOrder) return;
      sessionStorage.removeItem(PENDING_KEY);
      payBtn.disabled    = false;
      errMsg.textContent = '';
      recompute();
      // keepalive so the request still goes out if the availability check
      // reloads the page straight away.
      fetch('/api/checkout/cancel', {
        method:    'POST',
        headers:   { 'Content-Type': 'application/json' },
        body:      JSON.stringify({ device_id: DEVICE_ID, order_id: pendingOrder }),
        keepalive: true,
      }).catch(function() { /* best effort — timeout sweep is the fallback */ });
    });

    function formatCents(cents) {
      return '$' + (cents / 100).toFixed(2);
    }

    // Pay stays off while a stock check or checkout is under way, whatever
    // the steppers do: a second tap would start a second order, and backing
    // out of Square cancels only one, leaving the other to hold the fridge.
    function recompute() {
      var total = 0, anyQty = false;
      Object.keys(cart).forEach(function(id) {
        total += cart[id].qty * cart[id].price;
        if (cart[id].qty > 0) anyQty = true;
      });
      totalEl.textContent = formatCents(total);
      if (checkingStock || checkingOut) return;
      payBtn.disabled     = !anyQty;
      payBtn.textContent  = 'Pay';
    }

    // Scroll to the section rather than following the #link, so each tap
    // doesn't add a history entry the phone's back button has to step through.
    document.querySelectorAll('.section-chip').forEach(function(chip) {
      chip.addEventListener('click', function(e) {
        e.preventDefault();
        document.querySelector(chip.getAttribute('href')).scrollIntoView({ behavior: 'smooth' });
      });
    });

    // Listened for on the page rather than on each button, so the copies of
    // item rows on the "Forgot something?" step work too. Every copy of an
    // item's count is kept in step.
    document.addEventListener('click', function(e) {
      var btn = e.target.closest('.qty-btn');
      // Not once checkout has started: the order is being made from the
      // cart as it was, and the total shown should match it.
      if (!btn || checkingOut) return;
      var id     = btn.getAttribute('data-id');
      var action = btn.getAttribute('data-action');
      var row    = cart[id];
      if (!row) return;
      var next = row.qty + (action === 'up' ? 1 : -1);
      row.qty = Math.max(0, Math.min(row.maxQty, next));
      document.querySelectorAll('[data-qty-for="' + id + '"]').forEach(function(el) { el.textContent = row.qty; });
      recompute();
      showCartLine();
      saveCart();
    });

    // ── "Forgot something?" ──────────────────────────────────────────────────
    // After Pay, a few suggestions before going to Square: items often bought
    // with what's in the cart, then the best sellers of the categories the
    // admin picked. Skipped when there's nothing to suggest. A customer who
    // goes back to the menu and pays again sees it again only if their cart
    // now brings up something it hasn't shown them this visit, and then just
    // those items. The checkout bar stays put, so Pay from there goes ahead.
    var SUGGEST     = ${scriptJson(suggest)};
    var SUGGEST_MAX = 3;   // items per section
    // This visit's record of the step: ids, the items it has shown; had,
    // what was in the cart each time it opened. Neither is offered again (an
    // item taken out of the cart was taken out on purpose), and ids also
    // lets a checkout say which were added. at: when the customer last
    // tapped Pay, or the step last opened. together: which of ids were under
    // "Customers also bought"; visit: a random id that ties the step's
    // report of the visit to its checkout, for Insights; arm: the visit's
    // holdout test group, from the server (see joinTest), or null. A visit
    // ends VISIT_MS after its at, so a tab left open or reused later starts
    // afresh. A purchase doesn't end it: the thank-you page empties ids, had
    // and together, so the next purchase gets the step afresh, but keeps the
    // visit and its group.
    var SUGGEST_KEY = 'onigiri_suggested_' + DEVICE_ID;
    var VISIT_MS    = 30 * 60 * 1000;
    var card        = document.querySelector('.card');
    var shown       = null;   // { ids, had, at, together, visit, arm }
    var menuScroll  = 0;
    var cartLine       = document.getElementById('suggestCart');
    var stepOpenedAt   = 0;     // performance.now() when the step last opened
    var STEP_SETTLE_MS = 500;   // Pay on the step does nothing for this long

    function inCart(id) { return cart[id].qty > 0; }

    // "In your cart: …" at the top of the step, in menu order, so the total
    // adds up. Kept current as items are added there.
    function showCartLine() {
      if (!cartLine) return;
      var lines = rows
        .filter(function(r) { return inCart(r.getAttribute('data-id')); })
        .map(function(r) { return r.querySelector('.item-row-name').textContent + ' ×' + cart[r.getAttribute('data-id')].qty; });
      var label = document.createElement('strong');
      label.textContent = 'In your cart: ';
      cartLine.textContent = '';
      cartLine.appendChild(label);
      cartLine.appendChild(document.createTextNode(lines.join(', ')));
    }

    // The record, or null before the step has opened or once the visit is over.
    function visitRecord() {
      var s = shown;
      if (!s) {
        try { s = JSON.parse(sessionStorage.getItem(SUGGEST_KEY) || 'null'); } catch (e) { s = null; }
      }
      return s && Array.isArray(s.ids) && Date.now() - s.at < VISIT_MS ? s : null;
    }

    // a's ids, then any of b's not in it.
    function union(a, b) {
      return a.concat(b.filter(function(id) { return a.indexOf(id) === -1; }));
    }

    // Pay keeps the visit going, in either holdout test group alike.
    function touchVisit() {
      var rec = visitRecord();
      if (!rec) return;
      rec.at = Date.now();
      shown = rec;
      try { sessionStorage.setItem(SUGGEST_KEY, JSON.stringify(rec)); } catch (e) { /* storage unavailable */ }
    }

    // A record for a visit that starts without the step opening: held back by
    // the holdout test, or with nothing left to suggest by the time it was
    // let in.
    function startRecord(visit, arm) {
      shown = { ids: [], had: Object.keys(cart).filter(inCart), at: Date.now(), together: [], visit: visit, arm: arm };
      try { sessionStorage.setItem(SUGGEST_KEY, JSON.stringify(shown)); } catch (e) { /* storage unavailable */ }
    }

    // A random id for a visit: nothing about the customer goes into it.
    function newVisitId() {
      var bytes = new Uint8Array(16);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
      else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      return Array.prototype.map.call(bytes, function(b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
    }

    // Items that had a stepper when the page loaded. A sold-out row has
    // none to copy, so it isn't suggested even if it's been restocked since.
    var onSale = {};
    rows.forEach(function(r) { if (!r.classList.contains('soldout')) onSale[r.getAttribute('data-id')] = true; });

    // Stock right now, { item id: units left } for items still on the menu,
    // since this page's figures are from when it loaded. null if the answer
    // doesn't come within a couple of seconds; the page's figures do then.
    function freshStock() {
      var stock = fetch('/buy/' + encodeURIComponent(DEVICE_ID) + '/stock', { cache: 'no-store' })
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(d) { return (d && d.stock) || null; })
        .catch(function() { return null; });
      var giveUp = new Promise(function(resolve) { setTimeout(function() { resolve(null); }, 2500); });
      return Promise.race([stock, giveUp]);
    }

    // Units of an item the step can offer: what freshStock found (none for
    // an item no longer on the menu), else the page's own figure. Fresh
    // figures only ever rule items out (see onSale), so when the page's own
    // figures give nothing to suggest, neither would a check.
    function unitsLeft(id, stock) {
      return stock ? (stock[id] || 0) : cart[id].maxQty;
    }

    // [{ title, ids }]: up to SUGGEST_MAX in-stock items per section that
    // aren't in the cart yet, each in one section at most.
    function pickSuggestions(stock) {
      function inStock(id) { return onSale[id] && unitsLeft(id, stock) > 0; }
      var sections = [];
      var used = {};
      var menuOrder = rows.map(function(r) { return r.getAttribute('data-id'); });

      // Scored by how many orders had them with any item in the cart. sort
      // is stable, so ties keep menu order.
      var score = {};
      menuOrder.filter(inCart).forEach(function(id) {
        var others = SUGGEST.together[id] || {};
        Object.keys(others).forEach(function(o) { score[o] = (score[o] || 0) + others[o]; });
      });
      var together = menuOrder
        .filter(function(id) { return score[id] && !inCart(id) && inStock(id); })
        .sort(function(a, b) { return score[b] - score[a]; })
        .slice(0, SUGGEST_MAX);
      if (together.length) sections.push({ title: 'Customers also bought', ids: together, featured: true });
      together.forEach(function(id) { used[id] = true; });

      SUGGEST.sections.forEach(function(s) {
        // Something from this category is in the cart already, so it
        // wasn't forgotten.
        if (s.items.some(inCart)) return;
        var ids = s.items
          .filter(function(id) { return !used[id] && inStock(id); })
          .slice(0, SUGGEST_MAX);
        ids.forEach(function(id) { used[id] = true; });
        if (ids.length) sections.push({ title: s.title, ids: ids });
      });
      return sections;
    }

    // The step's sections for the cart as it is now, less what it has already
    // shown or found in the cart this visit, so it never offers the same item
    // twice. Empty means nothing new: Pay goes straight to payment.
    function newSuggestions(stock) {
      var rec  = visitRecord();
      // A held visit skips the step, except in test mode, which is outside
      // the test (the record may be from before test mode came on).
      if (rec && rec.arm === 'held' && !TEST_MODE) return [];
      var seen = {};
      if (rec) union(rec.ids, Array.isArray(rec.had) ? rec.had : []).forEach(function(id) { seen[id] = true; });
      return pickSuggestions(stock)
        .map(function(s) {
          return { title: s.title, featured: s.featured, ids: s.ids.filter(function(id) { return !seen[id]; }) };
        })
        .filter(function(s) { return s.ids.length > 0; });
    }

    // The step's items as reported to the server: [{ item_id, together }].
    function listed(sections) {
      var out = [];
      sections.forEach(function(s) {
        s.ids.forEach(function(id) { out.push({ item_id: id, together: Boolean(s.featured) }); });
      });
      return out;
    }

    // The holdout test, when the admin has it on: a visit about to see the
    // step for the first time has the server start it, which puts it in a
    // group at random: 'held' skips the step for the whole visit, 'shown'
    // sees it as usual, and Insights compares what the two spend. (null:
    // the test has been turned off since this page loaded.) The server
    // records the visit, with what the step would list. Resolves to { visit, arm }, or null if no answer comes within a
    // couple of seconds: the visit then goes on outside the test, under an
    // id of its own, so one the server may still have recorded stays apart.
    function joinTest(sections) {
      var started = fetch('/buy/' + encodeURIComponent(DEVICE_ID) + '/suggestions-visit', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ shown: listed(sections) }),
      })
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(d) {
          return d && typeof d.visit === 'string' && (d.arm === 'held' || d.arm === 'shown' || d.arm === null) ? d : null;
        })
        .catch(function() { return null; });
      var giveUp = new Promise(function(resolve) { setTimeout(function() { resolve(null); }, 2500); });
      return Promise.race([started, giveUp]);
    }

    // Each suggestion is a copy of its row on the menu, stepper and all, and
    // its + stops at what's left now (on the menu too). joined: the visit the
    // holdout test just started, { visit, arm }, whose opening the server
    // has recorded already; null otherwise.
    function openSuggestions(sections, stock, joined) {
      var list = document.getElementById('suggestList');
      var ids  = [];
      var together = [];   // the ids under "Customers also bought"
      list.innerHTML = '';
      sections.forEach(function(s) {
        var section = document.createElement('section');
        if (s.featured) {
          section.className = 'suggest-featured';
          var star = document.createElement('span');
          star.className = 'star-badge';
          star.setAttribute('aria-hidden', 'true');
          star.textContent = '★';
          section.appendChild(star);
        }
        var heading = document.createElement('h3');
        heading.className   = 'section-heading';
        heading.textContent = s.title;
        var items = document.createElement('div');
        items.className = 'item-list';
        s.ids.forEach(function(id) {
          items.appendChild(document.querySelector('.menu .item-row[data-id="' + id + '"]').cloneNode(true));
          cart[id].maxQty = unitsLeft(id, stock);
          ids.push(id);
          if (s.featured) together.push(id);
        });
        section.appendChild(heading);
        section.appendChild(items);
        list.appendChild(section);
      });
      var rec = visitRecord();
      shown = {
        ids:      union(rec ? rec.ids : [], ids),
        had:      union(rec && Array.isArray(rec.had) ? rec.had : [], Object.keys(cart).filter(inCart)),
        at:       Date.now(),
        together: union(rec && Array.isArray(rec.together) ? rec.together : [], together),
        visit:    rec && typeof rec.visit === 'string' ? rec.visit : joined ? joined.visit : newVisitId(),
        arm:      rec ? rec.arm || null : joined ? joined.arm : null,
      };
      stepOpenedAt = performance.now();
      try { sessionStorage.setItem(SUGGEST_KEY, JSON.stringify(shown)); } catch (e) { /* storage unavailable */ }
      if (!joined) reportShown(sections);

      showCartLine();
      menuScroll = window.scrollY;
      card.classList.add('suggesting');
      // So the phone's back button returns to the menu rather than leaving.
      // After a reload on the step, its history entry is still the current
      // one, so it's reused: a second would take two backs to leave.
      if (history.state && history.state.suggest) history.replaceState({ suggest: true }, '');
      else history.pushState({ suggest: true }, '');
      window.scrollTo(0, 0);
      document.getElementById('suggestTitle').focus({ preventScroll: true });
    }

    // Tells Insights the step opened with these sections. keepalive, so it
    // gets there even if the customer pays (and leaves the page) right away.
    // Only for Insights, so a failure is ignored.
    function reportShown(sections) {
      try {
        fetch('/buy/' + encodeURIComponent(DEVICE_ID) + '/suggestions-shown', {
          method:    'POST',
          headers:   { 'Content-Type': 'application/json' },
          keepalive: true,
          body:      JSON.stringify({ visit: shown.visit, shown: listed(sections) }),
        }).catch(function() {});
      } catch (e) { /* fetch unavailable */ }
    }

    // Back to menu goes through history too, so it and the phone's back
    // button leave the same history behind.
    window.addEventListener('popstate', function(e) {
      if ((e.state && e.state.suggest) || !card.classList.contains('suggesting')) return;
      card.classList.remove('suggesting');
      window.scrollTo(0, menuScroll);
    });
    // Not once checkout has started: the customer would be on the menu but
    // still sent to Square.
    if (SUGGEST) document.getElementById('suggestBack').addEventListener('click', function() {
      if (!checkingOut) history.back();
    });

    // Back from Square to the page as it was left, on the step: the customer
    // came back to change something, so show the whole menu. Closed here as
    // well as through history, in case a browser ignores going back while
    // it's still restoring the page.
    window.addEventListener('pageshow', function(e) {
      if (!e.persisted || !card.classList.contains('suggesting')) return;
      card.classList.remove('suggesting');
      window.scrollTo(0, menuScroll);
      history.back();
    });

    // Back to this page as it was left (from Square, or from the thank-you
    // page after paying): the thank-you page may have ended the visit since.
    // If storage can't be read, this page's own record stands.
    window.addEventListener('pageshow', function(e) {
      if (!e.persisted) return;
      try { shown = JSON.parse(sessionStorage.getItem(SUGGEST_KEY) || 'null'); } catch (err) { /* storage unavailable */ }
    });

    // Which suggestions are in the cart now, for the order's history, or
    // that the holdout test kept the step away. Only once the step has been
    // shown (or held back) this visit, which can't run out while the
    // customer is still on the step.
    function suggestionReport() {
      var rec = card.classList.contains('suggesting') && shown ? shown : visitRecord();
      if (!rec) return undefined;
      if (rec.arm === 'held' && !TEST_MODE) return { visit: rec.visit, held: true };
      var together = Array.isArray(rec.together) ? rec.together : [];
      return {
        visit: rec.visit,
        added: rec.ids
          .filter(function(id) { return cart[id] && inCart(id); })
          .map(function(id) { return { item_id: id, quantity: cart[id].qty, together: together.indexOf(id) !== -1 }; }),
      };
    }

    // Leaving the page (a reload, Back, or the availability check reloading
    // it) cuts a stock check short. Its answer is dropped, so the step isn't
    // opened, or recorded as seen, on the way out.
    var stockCheck = 0;   // bumped to drop the answer of the one under way
    window.addEventListener('pagehide', function() {
      if (!checkingStock) return;
      stockCheck++;
      checkingStock = false;
    });

    payBtn.addEventListener('click', function() {
      if (checkingStock || checkingOut) return;
      var onStep = card.classList.contains('suggesting');
      // The second tap of a double tap on Pay would land on the step's Pay,
      // in the same place, and skip the step before it could be read.
      if (onStep && performance.now() - stepOpenedAt < STEP_SETTLE_MS) return;
      touchVisit();
      if (!SUGGEST || onStep || !newSuggestions(null).length) {
        checkout();
        return;
      }
      // Stock is checked just before the step opens, so it only offers
      // what's there now. Pay waits for the answer, which is quick.
      checkingStock   = true;
      payBtn.disabled = true;
      var check = ++stockCheck;
      freshStock().then(function(stock) {
        if (check !== stockCheck) return;
        // The steppers still work meanwhile: the cart may be empty now.
        var picks = Object.keys(cart).some(inCart) ? newSuggestions(stock) : [];
        // A visit's first step, with the holdout test on, waits for the
        // server to start the visit in a group; later ones keep it (a held
        // visit never gets this far again).
        if (!picks.length || visitRecord() || !SUGGEST.holdout) {
          checkingStock = false;
          recompute();
          if (!Object.keys(cart).some(inCart)) return;
          if (!picks.length) checkout();
          else openSuggestions(picks, stock, null);
          return;
        }
        joinTest(picks).then(function(joined) {
          if (check !== stockCheck) return;
          checkingStock = false;
          recompute();
          if (!Object.keys(cart).some(inCart)) return;
          if (joined && joined.arm === 'held') {
            // Kept from the step, then straight on to payment. The record
            // keeps the step away for the rest of the visit.
            startRecord(joined.visit, 'held');
            checkout();
            return;
          }
          // The cart may have changed while the server answered.
          picks = newSuggestions(stock);
          if (picks.length) openSuggestions(picks, stock, joined);
          else {
            if (joined) startRecord(joined.visit, joined.arm);
            checkout();
          }
        });
      });
    });

    // The cart as checkout takes it: [{ item_id, quantity }].
    function cartItems() {
      return Object.keys(cart)
        .filter(function(id) { return cart[id].qty > 0; })
        .map(function(id) { return { item_id: id, quantity: cart[id].qty }; });
    }

    function checkout() {
      var items = cartItems();
      if (!items.length) return;

      checkingOut         = true;
      payBtn.disabled     = true;
      payBtn.textContent  = 'Starting checkout…';
      errMsg.textContent  = '';

      fetch('/api/checkout', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ device_id: DEVICE_ID, test: TEST_MODE, items: items, suggestions: suggestionReport() }),
      }).then(function(res) {
        return res.json().then(function(data) {
          // Test mode turned on or off since this page loaded. The cart is
          // saved, so reloading just shows the page as it now is.
          if (data.test_mode_changed) { window.location.reload(); return; }
          // The fridge became unavailable (restarting, paused...) since this
          // page loaded. Reloading shows the "back shortly" page.
          if (data.unavailable) { window.location.reload(); return; }
          if (!res.ok) throw new Error(data.error || 'Checkout failed');
          // Mark this checkout as in-flight so that if the customer backs
          // out of Square to edit their cart, the pageshow handler above
          // knows which pending order to free up instead of waiting it out.
          // The order exists by now, so storage failing mustn't stop them
          // paying for it: the timeout sweep frees it instead.
          try { sessionStorage.setItem(PENDING_KEY, data.order_id); } catch (e) { /* storage unavailable */ }
          window.location.href = data.checkout_url;
        });
      }).catch(function(e) {
        checkingOut = false;
        errMsg.textContent = e.message;
        recompute();
      });
    }

    recompute();
  </script>` : ''}
</body>
</html>`);
});

module.exports = router;
