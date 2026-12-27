'use strict';
const crypto = require('crypto');
const { Router } = require('express');
const {
  getOrder, updateOrder, isDuplicateEvent, claimPendingOrderForPayment, claimUnpaidOrderForLateRefund,
} = require('../orderStore');
const { decrementStockForItems, restoreStockForItems } = require('../itemStore');
const { getSquareOrder, createRefund, webhookConfig } = require('../square');
const { publishUnlock, isDeviceOnline } = require('../mqttClient');
const { logActivity } = require('../activityLog');

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /webhooks/square
// POST /webhooks/square-sandbox
// Square calls these after every payment state change: the first for real
// payments, the second (a separate subscription under Sandbox in the Square
// Developer Dashboard, with its own signature key) for orders placed in test
// mode. The sandbox one keeps working after test mode ends, so a late test
// payment is still recorded and refunded.
// We only act on payment.updated with status=COMPLETED.
router.post('/square',         squareWebhook(false));
router.post('/square-sandbox', squareWebhook(true));

function squareWebhook(sandbox) {
  return async (req, res) => {
    // 1. Acknowledge Square immediately (Square retries if it doesn't get 200 fast)
    res.sendStatus(200);

    try {
      await handleSquareWebhook(req, sandbox);
    } catch (err) {
      // This webhook fires for every payment on the Square account/location,
      // not just ones from our checkout flow (POS sales, Square's "send test
      // webhook" feature, etc.) — anything unexpected here must be logged and
      // dropped, never thrown, or one bad event takes the whole server down.
      console.error('[WEBHOOK] Unhandled error processing event:', err.message);
    }
  };
}

async function handleSquareWebhook(req, sandbox) {
  // 2. Verify the HMAC signature — must happen before any business logic
  if (!verifySquareSignature(req, webhookConfig(sandbox))) {
    const type = String(req.body?.type || 'event').replace(/[^\w.]/g, '').slice(0, 40);
    console.warn(`[WEBHOOK] ${sandbox ? 'Sandbox' : 'Live'} ${type} failed the signature check: ${signatureHint(req, sandbox)}. Ignoring it.`);
    return;
  }

  const body = req.body;

  // 3. Only handle payment.updated events
  if (body.type !== 'payment.updated') return;

  const event_id = body.event_id;
  const payment  = body?.data?.object?.payment;

  if (!payment) {
    console.warn('[WEBHOOK] Missing payment object in payload');
    return;
  }

  // 4. Only act on the final settled state
  if (payment.status !== 'COMPLETED') {
    console.log(`[WEBHOOK] Ignoring payment status: ${payment.status}`);
    return;
  }

  // 5. Deduplicate — Square retries delivery, so the same event_id can arrive
  //    multiple times. Process it exactly once.
  if (await isDuplicateEvent(event_id)) {
    console.log(`[WEBHOOK] Duplicate event_id ${event_id} — skipping`);
    return;
  }

  // 6. Resolve our internal order_id from the Square payment.
  //    reference_id is sometimes absent from the sandbox webhook payload,
  //    so we call GET /v2/orders/{square_order_id} to read it authoritatively.
  let order_id = payment.reference_id;

  if (!order_id && payment.order_id) {
    try {
      const squareOrder = await getSquareOrder(payment.order_id, sandbox);
      order_id = squareOrder.reference_id;
    } catch (err) {
      console.error('[WEBHOOK] Failed to fetch Square order:', err.message);
      return;
    }
  }

  // These two are the restaurant's other Square sales (register, online
  // ordering) on the same account — routine, so logged as info. console.warn
  // goes to stderr, which Railway shows as an error and buries real ones.
  if (!order_id) {
    console.log(`[WEBHOOK] Ignoring payment ${payment.id} — no reference_id, not a fridge sale`);
    return;
  }

  // reference_id can come from an unrelated payment on the same Square
  // account/location (POS sale, test webhook, etc.) — anything that isn't
  // one of our own order UUIDs was never going to match a row anyway, and
  // the DB driver throws on malformed UUID input rather than just returning
  // no rows, so check the shape first.
  if (!UUID_RE.test(order_id)) {
    console.log(`[WEBHOOK] Ignoring payment ${payment.id} — reference_id "${order_id}" isn't a fridge order`);
    return;
  }

  const order = await getOrder(order_id);
  if (!order) {
    console.warn(`[WEBHOOK] Unknown order_id ${order_id}`);
    return;
  }

  // A sandbox payment can never pay for a real order, nor a real payment for
  // a test one. Checked before anything is written, so a mismatched payment
  // can't claim the order, be recorded on it, or set off a refund.
  if (order.sandbox !== sandbox) {
    console.warn(`[WEBHOOK] ${sandbox ? 'Sandbox' : 'Live'} payment ${payment.id} for ${order.sandbox ? 'test' : 'live'} order ${order_id} — ignoring`);
    await logActivity({
      order_id, device_id: order.device_id, source: 'square', event: 'webhook_mode_mismatch',
      detail: { payment_id: payment.id, sandbox },
    });
    return;
  }

  // Use the amount Square actually charged (includes tax) rather than
  // re-summing order_items, which is pre-tax and would short-refund.
  const amount_cents = payment.amount_money?.amount ?? order.items.reduce((sum, it) => sum + it.quantity * it.unit_price_cents, 0);
  const paymentFields = { square_payment_id: payment.id, square_order_id: payment.order_id, total_cents: amount_cents };

  // 7. Claim the order for this payment. Only a still-pending order can be
  //    claimed, and only once, so duplicate notifications and the expiry
  //    sweep can't race it.
  if (!(await claimPendingOrderForPayment(order_id, paymentFields))) {
    // Not pending any more: either a repeat notification for a payment we've
    // already handled, or the customer paid after the order expired or was
    // cancelled (Square payment links never expire on their own). Refund the
    // latter rather than leave the customer charged for nothing.
    if (await claimUnpaidOrderForLateRefund(order_id, paymentFields)) {
      console.warn(`[WEBHOOK] Payment for order ${order_id} arrived after it was ${order.status} — refunding`);
      try {
        await createRefund({ payment_id: payment.id, order_id, device_id: order.device_id, amount_cents, reason: 'Checkout expired before payment completed', sandbox });
        console.log(`[REFUND] Square refund issued for order ${order_id} (late payment)`);
      } catch (refundErr) {
        console.error(`[REFUND] Square refund failed for order ${order_id}:`, refundErr.message);
      }
    } else {
      console.log(`[WEBHOOK] Order ${order_id} already in status ${order.status} — skipping`);
    }
    return;
  }

  // 8. Decrement stock for every item in the cart now that money has actually
  //    been captured. This is atomic across the whole order (see
  //    decrementStockForItems) — if stock ran out for even one line item
  //    between checkout creation and payment completion (race with another
  //    buyer), none of it is taken, and we refund instead of unlocking for
  //    items we don't have. Test orders leave stock alone, so a test run
  //    (pay, open, close) doesn't throw the counts off.
  const stockLines = order.sandbox ? [] : order.items.filter((it) => it.item_id).map((it) => ({ item_id: it.item_id, quantity: it.quantity }));

  if (stockLines.length > 0) {
    const ok = await decrementStockForItems(stockLines);
    if (!ok) {
      console.warn(`[WEBHOOK] Out of stock for order ${order_id} — refunding instead of unlocking`);
      await updateOrder(order_id, { status: 'refunded' });
      await logActivity({ order_id, device_id: order.device_id, source: 'server', event: 'out_of_stock' });
      try {
        await createRefund({ payment_id: payment.id, order_id, device_id: order.device_id, amount_cents, reason: 'Sold out before payment completed', sandbox });
        console.log(`[REFUND] Square refund issued for order ${order_id} (out of stock)`);
      } catch (refundErr) {
        console.error(`[REFUND] Square refund failed for order ${order_id}:`, refundErr.message);
      }
      return;
    }
  }

  // 9. Publish the MQTT unlock command
  try {
    publishUnlock(order.device_id, order_id);
    // Status advances to 'dispensing' when the device publishes an 'unlocked' event
    // (handled in index.js via the MQTT emitter).
    await logActivity({ order_id, device_id: order.device_id, source: 'server', event: 'unlock_sent' });
    // The fridge wasn't connected, so the unlock most likely never reaches
    // it. Nothing automatic happens (we can't be sure); this flags the order
    // in red for the store, and the customer's thank-you page says so too.
    if (!isDeviceOnline(order.device_id)) {
      console.warn(`[WEBHOOK] Order ${order_id} paid while ${order.device_id} was offline — unlock may not arrive`);
      await logActivity({ order_id, device_id: order.device_id, source: 'server', event: 'unlock_while_offline' });
    }
  } catch (err) {
    console.error(`[WEBHOOK] Failed to publish unlock for ${order_id}:`, err.message);
    await logActivity({ order_id, device_id: order.device_id, source: 'server', event: 'unlock_failed', detail: { error: err.message } });
    await updateOrder(order_id, { status: 'refunded' });
    if (stockLines.length > 0) await restoreStockForItems(stockLines);
    if (payment.id) {
      try {
        await createRefund({ payment_id: payment.id, order_id, device_id: order.device_id, amount_cents, reason: 'Fridge could not be unlocked', sandbox });
        console.log(`[REFUND] Square refund issued for order ${order_id}`);
      } catch (refundErr) {
        console.error(`[REFUND] Square refund failed for order ${order_id}:`, refundErr.message);
      }
    } else {
      console.warn(`[REFUND] No payment_id for order ${order_id} — skipping Square refund`);
    }
  }
}

// ── Square HMAC verification ──────────────────────────────────────────────────
// Square computes: Base64( HMAC-SHA256( signatureKey, notificationUrl + rawBody ) )
// https://developer.squareup.com/docs/webhooks/validate-webhooks

// key and url come from square.webhookConfig, for whichever subscription
// the request came in on.

function verifySquareSignature(req, { key: signatureKey, url: notificationUrl }) {
  const sigHeader      = req.headers['x-square-hmacsha256-signature'];

  if (!sigHeader || !signatureKey || !notificationUrl) {
    console.warn('[WEBHOOK] Missing signature header or env vars — skipping verification in dev');
    // In development you may not have these set yet; remove this bypass before production.
    return process.env.NODE_ENV !== 'production';
  }

  return signatureMatches(req, signatureKey, notificationUrl);
}

function signatureMatches(req, signatureKey, notificationUrl) {
  const sigHeader = req.headers['x-square-hmacsha256-signature'];
  if (!sigHeader || !signatureKey || !notificationUrl) return false;
  const rawBody  = req.rawBody?.toString('utf8') ?? JSON.stringify(req.body);
  const expected = crypto
    .createHmac('sha256', signatureKey)
    .update(notificationUrl + rawBody)
    .digest('base64');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(sigHeader),
      Buffer.from(expected)
    );
  } catch {
    return false; // buffers were different lengths
  }
}

// Why a webhook failed its signature check, for the log: tries the usual
// mix-ups and names the one that fits. Mentions URLs and variable names
// only, never a key.
function signatureHint(req, sandbox) {
  if (!req.headers['x-square-hmacsha256-signature']) return 'it has no signature header, so it isn’t from Square';
  const mine   = webhookConfig(sandbox);
  const other  = webhookConfig(!sandbox);
  const keyVar = sandbox ? 'SQUARE_SANDBOX_WEBHOOK_SIGNATURE_KEY' : 'SQUARE_WEBHOOK_SIGNATURE_KEY';
  const where  = sandbox ? 'Sandbox' : 'Production';
  if (!mine.key || !mine.url) return `${keyVar} or the webhook URL isn’t set`;

  // Square signs the subscription's URL exactly as entered.
  const variants = new Set();
  for (const u of [mine.url, other.url].filter(Boolean)) {
    for (const v of [u, u.replace(/^https:/, 'http:'), u.replace(/^http:/, 'https:')]) {
      variants.add(v); variants.add(v.endsWith('/') ? v.replace(/\/+$/, '') : v + '/');
      variants.add(v.replace('/webhooks/square-sandbox', '/webhooks/square'));
      variants.add(v.replace(/\/webhooks\/square(\/?)$/, '/webhooks/square-sandbox$1'));
    }
  }
  variants.delete(mine.url);
  for (const u of variants) {
    if (signatureMatches(req, mine.key, u)) {
      return `the subscription's URL is ${u}, but this server expects exactly ${mine.url}. Change the URL in Square (${where} → Webhooks) to match`;
    }
  }
  if (signatureMatches(req, other.key, mine.url) || [...variants].some((u) => signatureMatches(req, other.key, u))) {
    return `it's signed with the ${sandbox ? 'live' : 'sandbox'} webhook's key, so it comes from a ${sandbox ? 'Production' : 'Sandbox'} subscription that points at this ${sandbox ? 'sandbox' : 'live'} URL`;
  }
  if (other.key && mine.key === other.key) {
    return `${keyVar} is the same as the ${sandbox ? 'live' : 'sandbox'} key. Copy the signature key of the ${where} subscription instead`;
  }
  return `${keyVar} doesn't match the signature key of the ${where} subscription for ${mine.url}. Copy its Signature key into ${keyVar} again (no spaces or quotes)`;
}

module.exports = router;
