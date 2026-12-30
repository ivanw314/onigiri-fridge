'use strict';
const crypto = require('crypto');
const { pool, isUuid } = require('./db');
const { salesScope } = require('./orderStore');
const { MAX_SUGGEST_CATEGORIES } = require('./settingsStore');
const { sequentialTest, sampleRatioP, MIN_EACH } = require('./stats');

// How the buy page's "Forgot something?" step is doing, for Insights.
//
// Each checkout already records which suggestions the order took (the
// checkout_started activity row's detail.suggested, with detail.visit).
// This adds a row for every visit that saw the step, so a customer who left
// from it without paying shows up too. Anonymous: a visit is a random id,
// and lasts until 30 minutes after the customer last tapped Pay, across
// purchases in the same tab (see buy.js and thankyou.js).
//
// The holdout test (an admin option) answers whether the step adds sales at
// all, rather than just taking credit for items customers would have bought
// anyway. While it's on, each visit that's about to see the step for the
// first time asks the server to start it (startVisit), and the server puts
// it in one of two groups (arms) at random: 'held', a HOLDOUT_SHARE of them,
// skip the step and go straight to payment, and the rest, 'shown', see it
// as usual. Since chance alone decides which, any difference in what the
// two groups spend is down to the step. The server draws the group and
// records the visit before the page acts on it, so a page can't pick its
// group, and both groups are recorded the same way. A visit keeps its group
// for a second purchase in the same tab, so a held customer who comes back
// for something they forgot counts as one held visit.

// Share of visits the holdout test keeps from seeing the step: few enough
// that the step still runs for most customers. A bigger share would get an
// answer sooner, at the cost of more customers missing the step meanwhile.
// At one fridge's traffic (some 20 test visits a day), a 20% lift in spend
// per visit takes a few months to show clearly, 10% most of a year, and a
// small one may never (see stats.js).
const HOLDOUT_SHARE = 0.2;

// Visit ids as the buy page and startVisit make them, with room to spare.
const VISIT_ID = /^[A-Za-z0-9_-]{16,40}$/;
function isVisitId(v) { return typeof v === 'string' && VISIT_ID.test(v); }
// Items one opening of the step can list: up to SUGGEST_MAX (as in buy.js)
// under "Customers also bought" and in each picked category's section.
const SUGGEST_MAX = 3;
const MAX_SHOWN = SUGGEST_MAX * (1 + MAX_SUGGEST_CATEGORIES);
// Openings recorded per visit. A real one reopens a few times at most, so
// anything past this is someone posting by hand.
const MAX_OPENINGS = 20;
// Reports taken per minute, across every fridge, and new visits per day:
// far more customers than a fridge sees, but a stop to anyone filling the
// table on purpose.
const MAX_PER_MINUTE = 60;
const MAX_NEW_PER_DAY = 2000;
// A holdout test visit counts once it's this old, by when it has had time to
// pay: one still on the step (a 'shown' one) or on Square would count as $0.
const SETTLE_MS = 2 * 60 * 60 * 1000;
// Under UNBALANCED, with at least BALANCE_FROM visits, the groups' sizes are
// too far from HOLDOUT_SHARE to be chance (see sampleRatioP), and the test's
// result isn't shown as an answer. Strict, as it's checked on every look.
const UNBALANCED = 1e-6;
const BALANCE_FROM = 200;

const recent = [];                    // when the last reports came in (ms)
let today = { day: '', count: 0 };    // new visits recorded today (UTC)

// Whether a report can be taken now; counts it if so.
function takeReport() {
  const now = Date.now();
  while (recent.length && now - recent[0] > 60000) recent.shift();
  if (recent.length >= MAX_PER_MINUTE) return false;
  recent.push(now);
  return true;
}
function roomForNew() {
  const day = new Date().toISOString().slice(0, 10);
  if (today.day !== day) today = { day, count: 0 };
  return today.count < MAX_NEW_PER_DAY;
}

async function initSuggestionTable() {
  // shown: [{ item_id, together }], every item the step listed in the
  // visit, once each (for a held visit, would have); together is whether
  // it was under "Customers also bought" rather than a "Popular …" section.
  // arm: the visit's holdout test group, 'shown' or 'held', or null when it
  // isn't in the test.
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
  await pool.query('ALTER TABLE suggestion_visits ADD COLUMN IF NOT EXISTS arm TEXT');
  await pool.query('CREATE INDEX IF NOT EXISTS suggestion_visits_first_idx ON suggestion_visits (first_at)');
  console.log('[SUGGEST] Table ready');
}

// The step's items as the page reports them, checked and each listed once,
// or null if the report doesn't look like the buy page's. Items that aren't
// in the catalog are dropped (by onMenu), so a visit's row can't grow past
// the menu.
function shownItems(shown) {
  if (!Array.isArray(shown) || !shown.length || shown.length > MAX_SHOWN) return null;
  const seen = new Set();
  const items = [];
  for (const s of shown) {
    if (!s || !isUuid(s.item_id)) continue;
    const item = { item_id: s.item_id.toLowerCase(), together: s.together === true };
    const key = `${item.item_id} ${item.together}`;
    if (!seen.has(key)) { seen.add(key); items.push(item); }
  }
  return items.length ? items : null;
}

// items less any not in the catalog.
async function onMenu(items) {
  const { rows } = await pool.query('SELECT id::text AS id FROM items WHERE id::text = ANY($1::text[])', [items.map((i) => i.item_id)]);
  const known = new Set(rows.map((r) => r.id));
  return items.filter((i) => known.has(i.item_id));
}

// The step just opened in a visit, listing shown ([{ item_id, together }]).
// The visit's first report records it, outside the holdout test; later ones
// add to it. A visit the holdout test kept from the step is left alone.
// false if the report doesn't look like the buy page's. Never throws: it's
// only for Insights.
async function recordStepShown({ visit_id, device_id, sandbox, shown }) {
  if (!isVisitId(visit_id)) return false;
  const items = shownItems(shown);
  if (!items) return false;
  if (!takeReport()) return true;   // dropped, quietly
  try {
    const known = await onMenu(items);
    if (!known.length) return true;
    const params = [visit_id, device_id, Boolean(sandbox), JSON.stringify(known), MAX_OPENINGS];
    if (roomForNew()) {
      const { rows } = await pool.query(
        `INSERT INTO suggestion_visits (visit_id, device_id, sandbox, shown) VALUES ($1, $2, $3, $4)
         ON CONFLICT (visit_id) DO UPDATE
           SET last_at = NOW(), openings = suggestion_visits.openings + 1,
               shown = (SELECT COALESCE(jsonb_agg(DISTINCT e), '[]'::jsonb)
                        FROM jsonb_array_elements(suggestion_visits.shown || EXCLUDED.shown) e)
           WHERE suggestion_visits.device_id = EXCLUDED.device_id AND suggestion_visits.openings < $5
             AND suggestion_visits.arm IS DISTINCT FROM 'held'
         RETURNING (xmax = 0) AS inserted`,
        params
      );
      if (rows.length && rows[0].inserted) today.count++;
    } else {
      // No more new visits today: only ones already recorded.
      await pool.query(
        `UPDATE suggestion_visits
           SET last_at = NOW(), openings = openings + 1,
               shown = (SELECT COALESCE(jsonb_agg(DISTINCT e), '[]'::jsonb) FROM jsonb_array_elements(shown || $4::jsonb) e)
         WHERE visit_id = $1 AND device_id = $2 AND sandbox = $3 AND openings < $5 AND arm IS DISTINCT FROM 'held'`,
        params
      );
    }
  } catch (err) {
    console.error('[SUGGEST] Failed to record a visit:', err.message);
  }
  return true;
}

// A visit about to see the step for the first time, with the holdout test
// on as far as the page knows: shown, what the step would list. test:
// whether the test is on now (the page may be older than a change). Records
// the visit, in a group drawn here when test is on ('held': it won't see the
// step, so it has no opening), and returns { visit, arm } for the page to
// act on. { error } if the report doesn't look like the buy page's; null if
// it can't be recorded now (too many reports, or the database failed), when
// the page goes on outside the test.
async function startVisit({ device_id, sandbox, shown, test }) {
  const items = shownItems(shown);
  if (!items) return { error: 'shown must list the step’s items' };
  if (!takeReport() || !roomForNew()) return null;
  try {
    const known = await onMenu(items);
    if (!known.length) return { error: 'shown must list the step’s items' };
    const arm   = test ? (crypto.randomInt(1000000) < HOLDOUT_SHARE * 1000000 ? 'held' : 'shown') : null;
    const visit = crypto.randomBytes(16).toString('hex');
    await pool.query(
      `INSERT INTO suggestion_visits (visit_id, device_id, sandbox, shown, arm, openings)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [visit, device_id, Boolean(sandbox), JSON.stringify(known), arm, arm === 'held' ? 0 : 1]
    );
    today.count++;
    return { visit, arm };
  } catch (err) {
    console.error('[SUGGEST] Failed to start a visit:', err.message);
    return null;
  }
}

// The step's figures over a range of store-local days ({ from, to }, from
// null for all time; see getInsights). Visits count by the day the step
// first opened, orders by the day they were made. Only paid (complete)
// orders count as sales, and test-mode visits and orders don't count at
// all. Visits the holdout test kept from the step only count in its result
// (test), which covers the whole test since holdoutSince (an ISO time, see
// settingsStore.js) whatever the range. device_id: one fridge, or null for
// every fridge.
async function getSuggestionInsights(timezone, { from, to }, device_id = null, holdoutSince = null) {
  const inRange = (col) => `($2::date IS NULL OR ${col} >= $2::date::timestamp AT TIME ZONE $1)
                             AND ${col} < ($3::date + 1)::timestamp AT TIME ZONE $1`;
  const params = [timezone, from, to, device_id];
  const stepVisits = `NOT v.sandbox AND v.arm IS DISTINCT FROM 'held'
                      AND ($4::text IS NULL OR v.device_id = $4) AND ${inRange('v.first_at')}`;

  const [visitQ, sectionQ, lineQ, sinceQ, itemQ, categoryQ, testQ] = await Promise.all([
    // Visits that saw the step, how many went on to checkout (any checkout
    // carrying its id) and how many paid.
    pool.query(
      `SELECT COUNT(*)::int AS visits, COUNT(c.visit_id)::int AS checked_out,
              COUNT(*) FILTER (WHERE c.paid)::int AS paid_visits
       FROM suggestion_visits v
       LEFT JOIN (
         SELECT a.detail->>'visit' AS visit_id, BOOL_OR(o.status = 'complete') AS paid
         FROM activity_log a LEFT JOIN orders o ON o.id = a.order_id
         WHERE a.event = 'checkout_started' AND a.detail ? 'visit'
           AND ($2::date IS NULL OR a.created_at >= $2::date::timestamp AT TIME ZONE $1)
         GROUP BY 1
       ) c ON c.visit_id = v.visit_id
       WHERE ${stepVisits}`,
      params
    ),
    // How many of those visits each section was in: "Customers also bought"
    // ('together'), or the "Popular …" section of the item's category now.
    pool.query(
      `SELECT CASE WHEN s.together THEN 'together' ELSE COALESCE(i.category_id::text, 'other') END AS key,
              COUNT(DISTINCT v.visit_id)::int AS visits
       FROM suggestion_visits v
       CROSS JOIN LATERAL jsonb_to_recordset(v.shown) AS s(item_id TEXT, together BOOLEAN)
       LEFT JOIN items i ON i.id::text = s.item_id
       WHERE ${stepVisits}
       GROUP BY 1`,
      params
    ),
    // Every line of each paid order that saw the step, with what the
    // checkout said came from it.
    pool.query(
      `SELECT o.id AS order_id, a.detail->'suggested' AS suggested,
              oi.item_id::text AS item_id, oi.item_name, oi.quantity, oi.unit_price_cents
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
    // Each item's category now, and the categories' names, for naming the
    // "Popular …" sections.
    pool.query('SELECT id::text AS id, category_id::text AS category_id FROM items'),
    pool.query('SELECT id::text AS id, name FROM categories'),
    // Each holdout test visit since the test was first turned on, in the
    // order they came, with what it paid for: its paid orders' pre-tax total
    // and items, nothing if it didn't pay. Visits from the last SETTLE_MS
    // wait (see there).
    pool.query(
      `SELECT v.arm, COALESCE(p.revenue_cents, 0) AS revenue_cents, COALESCE(p.items, 0) AS items,
              p.visit_id IS NOT NULL AS paid
       FROM suggestion_visits v
       LEFT JOIN (
         SELECT a.detail->>'visit' AS visit_id,
                SUM(oi.quantity * oi.unit_price_cents) AS revenue_cents, SUM(oi.quantity) AS items
         FROM activity_log a
         JOIN orders o ON o.id = a.order_id AND o.status = 'complete' AND NOT o.sandbox
         JOIN order_items oi ON oi.order_id = o.id
         WHERE a.event = 'checkout_started' AND a.detail ? 'visit'
           AND ($2::timestamptz IS NULL OR a.created_at >= $2::timestamptz)
         GROUP BY 1
       ) p ON p.visit_id = v.visit_id
       WHERE v.arm IS NOT NULL AND NOT v.sandbox AND ($1::text IS NULL OR v.device_id = $1)
         AND ($2::timestamptz IS NULL OR v.first_at >= $2::timestamptz)
         AND v.first_at < NOW() - make_interval(secs => $3)
       ORDER BY v.first_at, v.visit_id`,
      [device_id, holdoutSince, SETTLE_MS / 1000]
    ),
  ]);

  const categoryOf   = new Map(itemQ.rows.map((r) => [r.id, r.category_id]));
  const categoryName = new Map(categoryQ.rows.map((r) => [r.id, r.name]));
  // A section is "Customers also bought" (key 'together'), the "Popular …"
  // section of a category (its id), or 'other' for an item in none.
  const sections = new Map();
  function section(key) {
    if (key !== 'together' && !categoryName.has(key)) key = 'other';
    if (!sections.has(key)) {
      const name = key === 'together' ? 'Customers also bought' : key === 'other' ? 'Other' : `Popular ${categoryName.get(key)}`;
      sections.set(key, { key, name, visits: 0, units: 0, revenue_cents: 0 });
    }
    return sections.get(key);
  }
  for (const r of sectionQ.rows) section(r.key).visits += r.visits;
  // The section a suggested line came from. null for one recorded before
  // sections were (it still counts in the totals).
  function lineSection(itemId, together) {
    if (together === undefined) return null;
    return section(together ? 'together' : categoryOf.get(itemId) || 'other');
  }

  // Lines by order, then the ones each order's checkout said were suggested:
  // by item id, or for a checkout recorded before ids were, by name; each
  // line counted once.
  const orders = new Map();
  for (const r of lineQ.rows) {
    if (!orders.has(r.order_id)) orders.set(r.order_id, { suggested: Array.isArray(r.suggested) ? r.suggested : [], lines: [] });
    orders.get(r.order_id).lines.push(r);
  }
  let took = 0, units = 0, revenue = 0;
  const byItem = new Map();
  for (const { suggested, lines } of orders.values()) {
    if (suggested.length) took++;
    const left = lines.slice();
    for (const s of suggested) {
      if (!s) continue;
      const i = left.findIndex((l) => (s.item_id ? l.item_id === s.item_id : l.item_name === s.item_name));
      if (i === -1) continue;
      const [line] = left.splice(i, 1);
      const cents = line.quantity * line.unit_price_cents;
      units   += line.quantity;
      revenue += cents;
      const key = line.item_id || line.item_name;
      const it = byItem.get(key) || { item_name: line.item_name, units: 0, revenue_cents: 0 };
      it.units += line.quantity;
      it.revenue_cents += cents;
      byItem.set(key, it);
      const sec = lineSection(line.item_id, s.together);
      if (sec) { sec.units += line.quantity; sec.revenue_cents += cents; }
    }
  }

  const v = visitQ.rows[0];
  return {
    test:          holdoutTest(testQ.rows),
    // Visits that saw the step, went on to checkout, and paid.
    visits:        v.visits,
    checked_out:   v.checked_out,
    paid_visits:   v.paid_visits,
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

// The holdout test's result, from its visits in the order they came: the two
// groups, each as { visits, paid, revenue_cents, items } (paid: visits that
// paid; the rest are what they paid for), and the verdict on spend per visit
// (a visit that didn't pay spent $0): estimate_cents, how much more a
// customer who saw the step spent than one who skipped it; base_cents,
// what one who skipped it spent; p, how likely a difference that big is to
// be chance, fair however often it's looked at (see stats.js), null until
// each group has min_each visits; direction, the sign of the difference p
// is about (1: saw it spent more). balanced is false when the groups' sizes
// are too far from share to be chance, when none of it can be trusted.
// null when the test has no visits yet.
function holdoutTest(rows) {
  if (!rows.length) return null;
  const totals = (arm) => {
    const own = rows.filter((r) => r.arm === arm);
    return {
      visits:        own.length,
      paid:          own.filter((r) => r.paid).length,
      revenue_cents: own.reduce((sum, r) => sum + Number(r.revenue_cents), 0),
      items:         own.reduce((sum, r) => sum + Number(r.items), 0),
    };
  };
  const shown = totals('shown');
  const held  = totals('held');
  const result = sequentialTest(rows.map((r) => ({ group: r.arm === 'shown' ? 'a' : 'b', y: Number(r.revenue_cents) })));
  return {
    share:          HOLDOUT_SHARE,
    min_each:       MIN_EACH,
    shown,
    held,
    p:              result.p,
    direction:      result.direction,
    estimate_cents: result.estimate,
    base_cents:     result.base,
    balanced:       rows.length < BALANCE_FROM || sampleRatioP(held.visits, rows.length, HOLDOUT_SHARE) >= UNBALANCED,
  };
}

module.exports = { HOLDOUT_SHARE, initSuggestionTable, recordStepShown, startVisit, getSuggestionInsights, isVisitId };
