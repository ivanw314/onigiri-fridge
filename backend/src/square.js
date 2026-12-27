'use strict';
const { logActivity } = require('./activityLog');

// Two sets of Square credentials. The live set (SQUARE_*) takes real money.
// The sandbox set (SQUARE_SANDBOX_*) is used for orders placed while a
// fridge is in test mode, so a test card works and nothing is charged.
// Every call says which set it's for: an order keeps the mode it was placed
// in, so a refund after test mode has ended still goes to the sandbox.

const SANDBOX_BASE = 'https://connect.squareupsandbox.com';

function creds(sandbox) {
  return sandbox ? {
    base:        SANDBOX_BASE,
    token:       process.env.SQUARE_SANDBOX_ACCESS_TOKEN,
    location_id: process.env.SQUARE_SANDBOX_LOCATION_ID,
  } : {
    // Sandbox:    https://connect.squareupsandbox.com
    // Production: https://connect.squareup.com
    base:        process.env.SQUARE_API_BASE || SANDBOX_BASE,
    token:       process.env.SQUARE_ACCESS_TOKEN,
    location_id: process.env.SQUARE_LOCATION_ID,
  };
}

// What Square signs each webhook with: the subscription's signature key and
// the exact URL it posts to. The sandbox subscription is a separate one, set
// up under Sandbox in the Square Developer Dashboard.
// Trimmed, as a space or newline pasted along with a key breaks every
// signature check.
const envValue = (name) => (process.env[name] || '').trim() || undefined;

function sandboxWebhookUrl() {
  if (envValue('SQUARE_SANDBOX_WEBHOOK_URL')) return envValue('SQUARE_SANDBOX_WEBHOOK_URL');
  const base = envValue('BASE_URL');
  return base ? `${base.replace(/\/+$/, '')}/webhooks/square-sandbox` : null;
}

function webhookConfig(sandbox) {
  return sandbox
    ? { key: envValue('SQUARE_SANDBOX_WEBHOOK_SIGNATURE_KEY'), url: sandboxWebhookUrl() }
    : { key: envValue('SQUARE_WEBHOOK_SIGNATURE_KEY'),         url: envValue('SQUARE_WEBHOOK_URL') };
}

// Test mode can only be turned on once every sandbox setting is there.
function sandboxConfigured() {
  const { token, location_id } = creds(true);
  const { key, url } = webhookConfig(true);
  return Boolean(token && location_id && key && url);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function squareFetch(sandbox, path, options = {}) {
  const { base, token } = creds(sandbox);
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      'Authorization':  `Bearer ${token}`,
      'Content-Type':   'application/json',
      'Square-Version': '2024-01-18',
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok) {
    console.error(`[SQUARE${sandbox ? ' sandbox' : ''}] API error:`, path, JSON.stringify(data));
    throw new Error(`Square ${res.status}: ${JSON.stringify(data.errors ?? data)}`);
  }
  return data;
}

// ── Tax lookup ────────────────────────────────────────────────────────────────
// Mirrors whatever sales tax rate is already configured on the physical
// Square terminal's catalog, instead of hardcoding a percentage that can
// drift out of sync with the dashboard. Cached in memory — tax codes change
// at most a few times a year, not worth a Square API call on every checkout.
// The sandbox has its own catalog, so its own cache. It usually has no tax
// set up, which is fine for a test, so its problems are logged as plain lines
// (console.error shows as an error on Railway).

const TAX_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const taxCache = {
  live:    { catalogObjectId: null, fetchedAt: 0 },
  sandbox: { catalogObjectId: null, fetchedAt: 0 },
};

async function getTaxCatalogObjectId(sandbox) {
  const mode = sandbox ? 'sandbox' : 'live';
  const logProblem = sandbox ? console.log : console.error;
  if (Date.now() - taxCache[mode].fetchedAt < TAX_CACHE_TTL_MS) {
    return taxCache[mode].catalogObjectId;
  }

  try {
    const data = await squareFetch(sandbox, '/v2/catalog/list?types=TAX');
    const enabledTaxes = (data.objects || []).filter((o) => o.tax_data?.enabled !== false);

    let match;
    if (process.env.SQUARE_TAX_NAME) {
      match = enabledTaxes.find((o) => o.tax_data?.name === process.env.SQUARE_TAX_NAME);
      if (!match) {
        logProblem(`[SQUARE] No enabled ${mode} catalog tax named "${process.env.SQUARE_TAX_NAME}" found — charging no tax`);
      }
    } else if (enabledTaxes.length === 1) {
      match = enabledTaxes[0];
    } else if (enabledTaxes.length > 1) {
      logProblem(
        `[SQUARE] Multiple enabled ${mode} catalog taxes found — set SQUARE_TAX_NAME to pick one:`,
        enabledTaxes.map((o) => o.tax_data?.name).join(', ')
      );
    }

    taxCache[mode] = { catalogObjectId: match?.id ?? null, fetchedAt: Date.now() };
  } catch (err) {
    logProblem(`[SQUARE] Failed to refresh ${mode} tax catalog, keeping last known value:`, err.message);
    // Don't let a transient API failure drop tax entirely — just retry on
    // the next TTL window instead of hammering Square with retries now.
    taxCache[mode] = { ...taxCache[mode], fetchedAt: Date.now() };
  }

  return taxCache[mode].catalogObjectId;
}

// ── createPaymentLink ─────────────────────────────────────────────────────────
// Creates a Square hosted checkout URL covering one or more distinct items
// (a cart). order_id is stored as reference_id on the Square order so we can
// correlate the webhook back to our internal order.
//
// line_items: [{ name, quantity, amount_cents }, ...]
// Returns: { checkout_url, square_order_id }

async function createPaymentLink({ order_id, line_items, redirect_url, sandbox = false }) {
  const { location_id } = creds(sandbox);
  if (!location_id) throw new Error(`${sandbox ? 'SQUARE_SANDBOX_LOCATION_ID' : 'SQUARE_LOCATION_ID'} env var not set`);

  const taxCatalogObjectId = await getTaxCatalogObjectId(sandbox);
  const taxes = taxCatalogObjectId
    ? [{ uid: 'sales_tax', catalog_object_id: taxCatalogObjectId, scope: 'ORDER' }]
    : undefined;

  const data = await squareFetch(sandbox, '/v2/online-checkout/payment-links', {
    method: 'POST',
    body: JSON.stringify({
      idempotency_key: order_id,
      order: {
        location_id,
        reference_id: order_id,
        line_items: line_items.map((li) => ({
          name:     li.name,
          quantity: String(li.quantity),
          base_price_money: {
            amount:   li.amount_cents,
            currency: 'USD',
          },
        })),
        ...(taxes ? { taxes } : {}),
      },
      checkout_options: {
        redirect_url,
      },
    }),
  });

  return {
    checkout_url:    data.payment_link.url,
    square_order_id: data.payment_link.order_id,
  };
}

// ── getSquareOrder ────────────────────────────────────────────────────────────
// Fetches a Square order by its Square-assigned order_id.
// Used in the webhook handler because the sandbox sometimes omits
// reference_id from the webhook payload — this call gets it authoritatively.

async function getSquareOrder(square_order_id, sandbox = false) {
  const data = await squareFetch(sandbox, `/v2/orders/${square_order_id}`);
  return data.order; // { id, reference_id, state, ... }
}

// ── createRefund ──────────────────────────────────────────────────────────────
// Issues a full refund for a completed Square payment.
// Called when an order transitions to 'refunded' after a failed or timed-out unlock.
// reason shows in the Square dashboard, so callers pass the real one.
// Every attempt is recorded on the order's activity timeline.
// sandbox: the order's own mode (orders.sandbox), not the fridge's current one.

async function createRefund({ payment_id, order_id, device_id = null, amount_cents, reason = 'Unlock timeout — item not dispensed', sandbox = false }) {
  const cents = amount_cents ?? parseInt(process.env.ITEM_PRICE_CENTS || '300', 10);
  const detail = { amount_cents: cents, reason, ...(sandbox ? { sandbox: true } : {}) };
  try {
    const data = await squareFetch(sandbox, '/v2/refunds', {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: `refund-${order_id}`,
        payment_id,
        reason,
        amount_money: {
          amount:   cents,
          currency: 'USD',
        },
      }),
    });
    await logActivity({ order_id, device_id, source: 'server', event: 'refund_issued', detail });
    return data;
  } catch (err) {
    await logActivity({ order_id, device_id, source: 'server', event: 'refund_failed', detail: { ...detail, error: err.message } });
    throw err;
  }
}

module.exports = { createPaymentLink, getSquareOrder, createRefund, webhookConfig, sandboxConfigured, sandboxWebhookUrl };