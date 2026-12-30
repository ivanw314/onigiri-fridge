'use strict';
const { Router } = require('express');
const { unavailability, unavailableMessage } = require('../availability');
const { createOrder, addOrderItems, updateOrder, getActiveOrderForDevice, cancelPendingOrder } = require('../orderStore');
const { getItem } = require('../itemStore');
const { isTestOn } = require('../deviceStore');
const { createPaymentLink } = require('../square');
const { logActivity } = require('../activityLog');
const { isVisitId } = require('../suggestionLog');

const router = Router();

const MAX_CART_LINES = 50;

// The buy page's "Forgot something?" report, { visit, added: [{ item_id,
// together }] } once the customer has seen that step, as the order's lines
// it covers: [{ item_id, item_name, quantity, together }], empty when they
// added nothing (together: it was under "Customers also bought"). null when
// the step wasn't shown, including { visit, held: true } from a customer the
// holdout test kept from seeing it. Names and quantities come from the order
// itself, so the page can't put anything in the history that isn't in the
// cart.
function suggestedLines(report, lines) {
  if (!report || report.held === true || !Array.isArray(report.added)) return null;
  const added = new Map(report.added.filter(Boolean).map((a) => [a.item_id, a]));
  return lines
    .filter(({ item }) => added.has(item.id))
    .map(({ item, quantity }) => ({ item_id: item.id, item_name: item.name, quantity, together: added.get(item.id).together === true }));
}

// The visit id the report carries, for matching this checkout to the step's
// own record of the visit (see suggestionLog.js), or null.
function suggestionVisit(report) {
  return report && isVisitId(report.visit) ? report.visit : null;
}

// POST /api/checkout
// Body: { device_id, test, items: [{ item_id, quantity }, ...], suggestions }
// test: whether the buy page showed the fridge in test mode.
// suggestions: optional, which "Forgot something?" items made it into the
// cart, or that the holdout test skipped the step (see suggestedLines). Only
// recorded in the order's history.
// Creates an internal order covering every distinct item in the cart,
// creates a single Square Quick Pay link for the whole cart, and returns
// the checkout URL for the browser to redirect to.
router.post('/', async (req, res) => {
  const { device_id } = req.body;
  const cartInput = req.body.items;

  if (!device_id) {
    return res.status(400).json({ error: 'device_id is required' });
  }
  if (!Array.isArray(cartInput) || cartInput.length === 0) {
    return res.status(400).json({ error: 'items is required and must be a non-empty array' });
  }
  if (cartInput.length > MAX_CART_LINES) {
    return res.status(400).json({ error: 'Too many distinct items in one order.' });
  }

  // Guard: don't create a payment while the fridge can't take an order
  // (offline, restarting, updating, sales paused). The buy page already
  // checks, but it may have been open since before; unavailable tells it to
  // reload, which shows the "back shortly" page.
  const down = unavailability(device_id);
  if (down) {
    return res.status(503).json({ error: `${unavailableMessage(down)} Please try again shortly.`, unavailable: true });
  }

  // Read once: the order keeps this mode for good, whatever the fridge's
  // test mode does afterwards. If it changed since the page loaded, the
  // customer decided to pay without seeing that (a tester about to be
  // charged for real when test mode ran out, or a customer about to be sent
  // to the sandbox), so the page reloads instead.
  const sandbox = isTestOn(device_id);
  if (Boolean(req.body.test) !== sandbox) {
    return res.status(409).json({ error: 'Test mode just changed. Reloading…', test_mode_changed: true });
  }

  // Resolve + validate each cart line against the live catalog before
  // creating anything.
  const resolvedLines = [];
  const seenItemIds = new Set();
  for (const line of cartInput) {
    const item_id = line?.item_id;
    if (!item_id || seenItemIds.has(item_id)) {
      return res.status(400).json({ error: 'Each item may only appear once in the cart.' });
    }
    seenItemIds.add(item_id);

    const item = await getItem(item_id);
    if (!item || !item.active) {
      return res.status(400).json({ error: 'One of the selected items is no longer available.' });
    }

    const quantity = Math.max(1, Math.min(10, parseInt(line.quantity ?? 1, 10) || 1));

    // Soft pre-check — the authoritative, race-safe decrement happens once
    // the webhook confirms payment. This just avoids generating a Square
    // checkout link for something that's visibly already sold out.
    if (item.stock < quantity) {
      return res.status(409).json({ error: `Not enough stock for ${item.name}.` });
    }

    resolvedLines.push({ item, quantity });
  }

  const activeOrder = await getActiveOrderForDevice(device_id);
  if (activeOrder) {
    return res.status(409).json({ error: 'An order is already in progress. Please wait for it to finish.' });
  }

  // 1. Create the order shell, then snapshot each cart line as an order_item
  //    — item name/price are captured now so later catalog edits or
  //    deletions never affect this order's display or refund amount.
  const order = await createOrder({ device_id, sandbox });

  try {
    await addOrderItems(order.id, resolvedLines.map(({ item, quantity }) => ({
      item_id:          item.id,
      item_name:        item.name,
      unit_price_cents: item.price_cents,
      quantity,
    })));

    // 2. Build the Square payment link — one line item per cart entry
    const BASE_URL     = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
    const redirect_url = `${BASE_URL}/thank-you?order_id=${order.id}`;

    const { checkout_url, square_order_id } = await createPaymentLink({
      order_id: order.id,
      redirect_url,
      sandbox: order.sandbox,
      line_items: resolvedLines.map(({ item, quantity }) => ({
        name:         item.name,
        quantity,
        amount_cents: item.price_cents,
      })),
    });

    // Attach the Square order ID so the webhook handler can match it back
    await updateOrder(order.id, { square_order_id });
    const report    = req.body.suggestions;
    const held      = Boolean(report && report.held === true);
    const suggested = suggestedLines(report, resolvedLines);
    const visit     = (suggested || held) && suggestionVisit(report);
    const detail = {
      ...(order.sandbox && { sandbox: true }),
      ...(suggested && { suggested }),
      ...(held && { held: true }),
      ...(visit && { visit }),
    };
    await logActivity({
      order_id: order.id, device_id, source: 'customer', event: 'checkout_started',
      detail: Object.keys(detail).length ? detail : null,
    });

    return res.json({ checkout_url, order_id: order.id });

  } catch (err) {
    console.error('[CHECKOUT] Error:', err.message);
    await logActivity({ order_id: order.id, device_id, source: 'server', event: 'checkout_failed', detail: { error: err.message } });
    // Don't leave a dangling pending order — mark it refunded
    // (no payment was taken, so no actual refund needed, just state cleanup)
    await updateOrder(order.id, { status: 'refunded' });
    return res.status(502).json({ error: 'Could not create checkout. Please try again.' });
  }
});

// POST /api/checkout/cancel
// Body: { device_id, order_id }
// Called when a customer backs out of the Square checkout page (e.g. to go
// add a forgotten item to the cart). Frees up the order they started
// immediately rather than making them wait out the abandonment timeout.
// A no-op if the order already advanced past 'pending' (paid, etc.) or
// isn't theirs.
router.post('/cancel', async (req, res) => {
  const { device_id, order_id } = req.body;
  if (!device_id) {
    return res.status(400).json({ error: 'device_id is required' });
  }
  await cancelPendingOrder(device_id, order_id);
  res.json({ ok: true });
});

module.exports = router;
