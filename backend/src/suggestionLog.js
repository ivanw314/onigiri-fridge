'use strict';
const { pool, isUuid } = require('./db');
const { salesScope } = require('./orderStore');

// How the buy page's "Forgot something?" step is doing, for Insights.
//
// Each checkout already records which suggestions the order took (the
// checkout_started activity row's detail.suggested, with detail.visit).
// This adds a row for every visit that saw the step, so a customer who left
// from it without paying shows up too. Anonymous: a visit is a random id
// the page makes up, and lasts until the purchase or 30 minutes (see buy.js).

// Visit ids as the buy page makes them, with room to spare.
const VISIT_ID = /^[A-Za-z0-9_-]{16,40}$/;
function isVisitId(v) { return typeof v === 'string' && VISIT_ID.test(v); }
// Items one opening of the step can list: a few per section.
const MAX_SHOWN = 30;
// Openings recorded per visit. A real one reopens a few times at most, so
// anything past this is someone posting by hand.
const MAX_OPENINGS = 20;
// Reports taken per minute, across every fridge: far more customers than a
// fridge sees, but a stop to anyone filling the table on purpose.
const MAX_PER_MINUTE = 60;
const recent = [];   // when the last reports came in (ms)

async function initSuggestionTable() {
  // shown: [{ item_id, together }], every item the step listed in the
  // visit; together is whether it was under "Customers also bought" rather
  // than a "Popular …" section.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suggestion_visits (
      visit_id  TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      sandbox   BOOLEAN NOT NULL DEFAULT FALSE,
      first_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      openings  INT NOT NULL DEFAULT 1,
      shown     JSONB NOT NULL DEFAULT '[]'
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS suggestion_visits_first_idx ON suggestion_visits (first_at)');
  console.log('[SUGGEST] Table ready');
}

// The step just opened in a visit, listing shown ([{ item_id, together }]).
// false if the report doesn't look like the buy page's. Never throws: it's
// only for Insights.
async function recordStepShown({ visit_id, device_id, sandbox, shown }) {
  if (!isVisitId(visit_id)) return false;
  if (!Array.isArray(shown) || !shown.length || shown.length > MAX_SHOWN) return false;
  const items = shown
    .filter((s) => s && isUuid(s.item_id))
    .map((s) => ({ item_id: s.item_id, together: s.together === true }));
  if (!items.length) return false;
  const now = Date.now();
  while (recent.length && now - recent[0] > 60000) recent.shift();
  if (recent.length >= MAX_PER_MINUTE) return true;   // dropped, quietly
  recent.push(now);
  try {
    await pool.query(
      `INSERT INTO suggestion_visits (visit_id, device_id, sandbox, shown) VALUES ($1, $2, $3, $4)
       ON CONFLICT (visit_id) DO UPDATE
         SET last_at = NOW(), openings = suggestion_visits.openings + 1,
             shown = suggestion_visits.shown || EXCLUDED.shown
         WHERE suggestion_visits.device_id = EXCLUDED.device_id AND suggestion_visits.openings < $5`,
      [visit_id, device_id, Boolean(sandbox), JSON.stringify(items), MAX_OPENINGS]
    );
  } catch (err) {
    console.error('[SUGGEST] Failed to record a visit:', err.message);
  }
  return true;
}

// The step's figures over a range of store-local days ({ from, to }, from
// null for all time; see getInsights). Visits count by the day the step
// first opened, orders by the day they were made. Only paid (complete)
// orders count as sales, and test visits and orders don't count at all.
// device_id: one fridge, or null for every fridge.
async function getSuggestionInsights(timezone, { from, to }, device_id = null) {
  const inRange = (col) => `($2::date IS NULL OR ${col} >= $2::date::timestamp AT TIME ZONE $1)
                             AND ${col} < ($3::date + 1)::timestamp AT TIME ZONE $1`;
  const params = [timezone, from, to, device_id];

  const [visitQ, lineQ, sinceQ, itemQ] = await Promise.all([
    // Each visit, whether it went on to checkout (any checkout carrying its
    // id) and whether it paid.
    pool.query(
      `SELECT v.visit_id, v.shown, c.visit_id IS NOT NULL AS checked_out, COALESCE(c.paid, FALSE) AS paid
       FROM suggestion_visits v
       LEFT JOIN (
         SELECT a.detail->>'visit' AS visit_id, BOOL_OR(o.status = 'complete') AS paid
         FROM activity_log a LEFT JOIN orders o ON o.id = a.order_id
         WHERE a.event = 'checkout_started' AND a.detail ? 'visit'
           AND ($2::date IS NULL OR a.created_at >= $2::date::timestamp AT TIME ZONE $1)
         GROUP BY 1
       ) c ON c.visit_id = v.visit_id
       WHERE NOT v.sandbox AND ($4::text IS NULL OR v.device_id = $4) AND ${inRange('v.first_at')}`,
      params
    ),
    // Every line of each paid order that saw the step, with what the
    // checkout said came from it.
    pool.query(
      `SELECT o.id AS order_id, a.detail->'suggested' AS suggested,
              oi.item_id, oi.item_name, oi.quantity, oi.unit_price_cents
       FROM activity_log a
       JOIN orders o ON o.id = a.order_id
       JOIN order_items oi ON oi.order_id = o.id
       WHERE a.event = 'checkout_started' AND a.detail ? 'suggested'
         AND ($2::date IS NULL OR a.created_at >= $2::date::timestamp AT TIME ZONE $1)
         AND o.status = 'complete' AND ${salesScope('o', 4)} AND ${inRange('o.created_at')}`,
      params
    ),
    // When visits started being recorded.
    pool.query(
      `SELECT to_char(MIN(first_at) AT TIME ZONE $1, 'YYYY-MM-DD') AS since
       FROM suggestion_visits WHERE NOT sandbox AND ($2::text IS NULL OR device_id = $2)`,
      [timezone, device_id]
    ),
    // Each item's category now, for naming the "Popular …" sections.
    pool.query(`SELECT i.id, c.id AS category_id, c.name AS category FROM items i LEFT JOIN categories c ON c.id = i.category_id`),
  ]);

  const category = new Map(itemQ.rows.map((r) => [r.id, r]));
  // A section is "Customers also bought" (key 'together') or the "Popular …"
  // section of the item's category. null for a line recorded before sections
  // were (it still counts in the totals).
  const sections = new Map();
  function section(itemId, together) {
    if (together === undefined) return null;
    const c = together ? null : category.get(itemId);
    const key = together ? 'together' : c && c.category_id ? c.category_id : 'other';
    if (!sections.has(key)) {
      sections.set(key, {
        key,
        name: together ? 'Customers also bought' : c && c.category ? `Popular ${c.category}` : 'Other',
        visits: 0, units: 0, revenue_cents: 0,
      });
    }
    return sections.get(key);
  }

  const visits = visitQ.rows;
  for (const v of visits) {
    const seen = new Set();
    for (const s of Array.isArray(v.shown) ? v.shown : []) {
      const sec = section(s.item_id, s.together === true);
      if (!seen.has(sec)) { seen.add(sec); sec.visits++; }
    }
  }

  // Lines by order, then the ones each order's checkout said were suggested
  // (matched by name: the checkout recorded names from the order itself).
  const orders = new Map();
  for (const r of lineQ.rows) {
    if (!orders.has(r.order_id)) orders.set(r.order_id, { suggested: Array.isArray(r.suggested) ? r.suggested : [], lines: [] });
    orders.get(r.order_id).lines.push(r);
  }
  let took = 0, units = 0, revenue = 0;
  const byItem = new Map();
  for (const { suggested, lines } of orders.values()) {
    if (suggested.length) took++;
    for (const s of suggested) {
      const line = lines.find((l) => l.item_name === s.item_name);
      if (!line) continue;
      const cents = line.quantity * line.unit_price_cents;
      units   += line.quantity;
      revenue += cents;
      const it = byItem.get(line.item_name) || { item_name: line.item_name, units: 0, revenue_cents: 0 };
      it.units += line.quantity;
      it.revenue_cents += cents;
      byItem.set(line.item_name, it);
      const sec = section(line.item_id, s.together);
      if (sec) { sec.units += line.quantity; sec.revenue_cents += cents; }
    }
  }

  return {
    // Visits that saw the step, went on to checkout, and paid.
    visits:        visits.length,
    checked_out:   visits.filter((v) => v.checked_out).length,
    paid_visits:   visits.filter((v) => v.paid).length,
    // Paid orders that saw the step, and how many took a suggestion.
    orders:        orders.size,
    took,
    // Suggested items in those orders.
    units,
    revenue_cents: revenue,
    items:         [...byItem.values()].sort((a, b) => b.units - a.units || b.revenue_cents - a.revenue_cents).slice(0, 5),
    // "Customers also bought" first, then the "Popular …" sections.
    sections:      [...sections.values()].sort((a, b) => (b.key === 'together') - (a.key === 'together') || b.visits - a.visits),
    visits_since:  sinceQ.rows[0].since,
  };
}

module.exports = { initSuggestionTable, recordStepShown, getSuggestionInsights, isVisitId };
