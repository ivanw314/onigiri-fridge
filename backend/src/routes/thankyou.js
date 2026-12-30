'use strict';
const { Router } = require('express');
const { getOrder } = require('../orderStore');
const { isUuid } = require('../db');

const router = Router();

router.get('/', async (req, res) => {
  const { order_id } = req.query;
  // Anything that isn't an order ID can't match an order, and order_id is
  // echoed into the page's <script> below, so reject it up front.
  if (!isUuid(order_id)) return res.redirect('/');

  let order = null;
  try {
    order = await getOrder(order_id);
  } catch (err) {
    // Still render the page — it polls for live status on its own.
    console.error('[THANKYOU] Failed to load order:', err.message);
  }

  const itemNames  = (order?.items || []).map((it) => it.item_name);
  const itemLabel  = itemNames.length > 0 ? itemNames.join(', ') : (process.env.ITEM_NAME || 'items');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Thank you!</title>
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
    h1       { font-size: 1.4rem; font-weight: 700; margin-bottom: 1.5rem; }
    #status  { font-size: 1.1rem; color: #444; min-height: 4rem; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 0.75rem; }
    .open    { color: #1a7a1a; font-weight: 700; font-size: 1.3rem; }
    .done    { color: #555; }
    .err     { color: #c00; }
    .spinner {
      width: 2rem; height: 2rem;
      border: 3px solid #e0e0e0;
      border-top-color: #333;
      border-radius: 50%;
      animation: spin 0.7s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .test-note { margin-top: 1.5rem; font-size: 0.8rem; color: #6b4e00; }
    .lost      { color: #444; font-size: 0.95rem; line-height: 1.45; }
    .lost strong { display: block; color: #b45309; font-size: 1.05rem; margin-bottom: 0.4rem; }
    .order-ref { display: block; margin-top: 0.6rem; font-size: 0.8rem; color: #888; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Payment received! 🎉</h1>
    <div id="status">
      <div class="spinner"></div>
      <span>Unlocking fridge…</span>
    </div>
    ${order?.sandbox ? '<p class="test-note">Test order: paid through Square&#39;s sandbox, no real charge.</p>' : ''}
  </div>

  <script>
    const ORDER_ID  = ${JSON.stringify(order_id)};
    const ITEM_NAME = ${JSON.stringify(itemLabel)};
    const DEVICE_ID = ${JSON.stringify(order?.device_id ?? null)};
    // This checkout is over: the buy page's cart starts empty again, and its
    // "Forgot something?" step can show again for this tab's next purchase
    // without counting that purchase's items as added from this one's. The
    // visit itself goes on (its id and holdout test group), so a customer
    // who comes straight back for something they forgot stays in the same
    // group, and Insights counts both purchases as one visit's.
    try {
      if (DEVICE_ID) {
        sessionStorage.removeItem('onigiri_cart_' + DEVICE_ID);
        const key = 'onigiri_suggested_' + DEVICE_ID;
        let rec = null;
        try { rec = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch (e) { rec = null; }
        if (rec && typeof rec.visit === 'string') {
          sessionStorage.setItem(key, JSON.stringify({ ids: [], had: [], together: [], at: rec.at, visit: rec.visit, arm: rec.arm || null }));
        } else {
          sessionStorage.removeItem(key);
        }
      }
    } catch (e) { /* storage unavailable */ }
    // This order is paid, so the buy page mustn't treat it as a checkout the
    // customer backed out of: going back to it before Square's payment
    // notice arrives would otherwise cancel it, and the payment be refunded.
    try {
      const PENDING_KEY = 'onigiri_checkout_pending_' + DEVICE_ID;
      if (DEVICE_ID && sessionStorage.getItem(PENDING_KEY) === ORDER_ID) sessionStorage.removeItem(PENDING_KEY);
    } catch (e) { /* storage unavailable */ }
    const statusEl  = document.getElementById('status');
    let done = false;
    let currentStatus = 'pending';
    let fridgeLost = false;   // the fridge dropped off before unlocking

    function setStatus(html) {
      statusEl.innerHTML = html;
    }

    function applyStatus(status) {
      if (done) return;
      currentStatus = status;
      switch (status) {
        case 'dispensing':
        case 'unlocked':
          setStatus('<span class="open">🔓 Open the fridge door now!</span>');
          break;
        case 'complete':
          done = true;
          evtSource.close();
          setStatus('<span class="done">Enjoy your ' + ITEM_NAME + '! 🍙</span>');
          break;
        case 'timed_out':
          done = true;
          evtSource.close();
          setStatus('<span class="err">The fridge wasn&#39;t opened in time &#8212; your payment has been refunded automatically.</span>');
          break;
        case 'refunded':
          done = true;
          evtSource.close();
          setStatus('<span class="err">Something went wrong &#8212; you&#39;ll be refunded automatically.</span>');
          break;
      }
    }

    const evtSource = new EventSource('/api/orders/' + ORDER_ID + '/status');

    evtSource.onmessage = (e) => {
      const { status } = JSON.parse(e.data);
      applyStatus(status);
    };

    evtSource.onerror = () => {
      // Don't close — browser will auto-reconnect SSE.
      // Poll once as a safety net in case we missed an event while disconnected.
      fetch('/api/orders/' + ORDER_ID + '/status/poll')
        .then(r => r.json())
        .then(({ status }) => applyStatus(status))
        .catch(() => {});
    };

    // While waiting for the unlock, check the fridge is still connected. If it
    // drops off first, the unlock may never reach it, so say so instead of
    // spinning forever. If the unlock does arrive after all, applyStatus
    // replaces this with "Open the fridge door now!".
    const fridgeCheck = DEVICE_ID && setInterval(() => {
      if (done || currentStatus === 'dispensing' || currentStatus === 'unlocked') { clearInterval(fridgeCheck); return; }
      fetch('/buy/' + encodeURIComponent(DEVICE_ID) + '/status', { cache: 'no-store' })
        .then(r => r.json())
        .then((s) => {
          if (s.connected !== false || fridgeLost || done || currentStatus === 'dispensing') return;
          fridgeLost = true;
          setStatus('<p class="lost"><strong>The fridge lost its connection before it could unlock.</strong>' +
            'Your payment went through. If the fridge doesn&#39;t open, please let the store know and they&#39;ll refund you.' +
            '<span class="order-ref">Order ' + ORDER_ID.slice(0, 8) + '</span></p>');
        })
        .catch(() => {});
    }, 5000);

    // Only show the patience message if we're still waiting for the fridge to unlock.
    // Don't overwrite "Open the fridge door now!" if dispensing has already been reached,
    // or the lost-connection message.
    setTimeout(() => {
      if (!done && !fridgeLost && currentStatus !== 'dispensing') {
        setStatus('<span>Taking a little longer than usual… please wait.</span>');
      }
    }, 30_000);
  </script>
</body>
</html>`);
});

module.exports = router;