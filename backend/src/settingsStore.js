'use strict';
const { pool, isUuid } = require('./db');

// Store-wide settings the admin can change from the panel. Kept in the
// database rather than env vars so a change takes effect immediately and
// survives redeploys.

// Time zones the admin panel offers. "Today" in the sales stats starts at
// midnight in whichever one is chosen.
const US_TIMEZONES = [
  { id: 'America/Los_Angeles', label: 'Pacific' },
  { id: 'America/Denver',      label: 'Mountain' },
  { id: 'America/Phoenix',     label: 'Arizona (no daylight saving)' },
  { id: 'America/Chicago',     label: 'Central' },
  { id: 'America/New_York',    label: 'Eastern' },
  { id: 'America/Anchorage',   label: 'Alaska' },
  { id: 'Pacific/Honolulu',    label: 'Hawaii' },
];

const DEFAULTS = {
  timezone:    'America/Los_Angeles',
  // ISO weekdays (1 = Monday … 7 = Sunday) the fridge isn't in use. Insights
  // don't count them as days when averaging. Stored as e.g. "6,7".
  closed_days: [],
  // One-off closures such as vacations and holidays, as store-local date
  // ranges: [{ from: '2026-12-24', to: '2027-01-02' }], from <= to, both
  // days closed. Treated like closed weekdays. Stored as JSON.
  closed_dates: [],
  // Where the fridge is, for weather (see weather.js): zip (null when set
  // from coordinates), lat, lon, place, station, station_name, forecast_url.
  // Stored as JSON.
  weather_location: null,
  // The buy page's "Forgot something?" step, shown after Pay: together turns
  // on its "Customers also bought" section (items often bought with what's
  // in the cart), and categories lists the
  // categories (by id) that get a "Popular …" section. Nothing on means no
  // step. holdout turns on the holdout test: a random share of the customers
  // who'd see the step skip it, so Insights can compare (see
  // suggestionLog.js). Stored as JSON.
  suggestions: { together: true, categories: [], holdout: false },
  // When the holdout test was last turned on (an ISO time), or null if it
  // never has been. Insights reports on the test since then, so turning it
  // on again starts a new one. Set by the server, not the admin panel.
  holdout_since: null,
};

async function initSettingsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  console.log('[SETTINGS] Table ready');
}

// Every setting, with defaults filled in for any never saved.
async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const settings = { ...DEFAULTS };
  for (const { key, value } of rows) {
    if (key === 'closed_days') settings.closed_days = value ? value.split(',').map(Number) : [];
    else if (key === 'closed_dates' || key === 'weather_location') settings[key] = JSON.parse(value);
    // A broken value (only possible by editing the database) falls back to
    // the default, so the admin panel can still load and save over it.
    else if (key === 'suggestions') {
      try { settings.suggestions = normalizeSuggestions(JSON.parse(value)); } catch { /* keep the default */ }
    }
    else if (key in DEFAULTS) settings[key] = value;
  }
  return settings;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, value]
  );
  console.log(`[SETTINGS] ${key} → ${value}`);
}

// Settings that hold passwords (the MQTT broker logins). Stored as JSON in
// the same table, but never logged and never part of getSettings(), which
// only returns the keys in DEFAULTS. null deletes the setting.
async function getPrivateSetting(key) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? JSON.parse(rows[0].value) : null;
}

async function setPrivateSetting(key, value) {
  if (value == null) {
    await pool.query('DELETE FROM settings WHERE key = $1', [key]);
  } else {
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value)]
    );
  }
  console.log(`[SETTINGS] ${key} ${value == null ? 'cleared' : 'saved'}`);
}

// ── Closed days ───────────────────────────────────────────────────────────────

const MAX_CLOSURE_DAYS = 366;   // longest single closed date range
const MAX_CLOSURES     = 200;   // closed date ranges kept

function isDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;   // rejects 2026-02-30
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

// Checks closed date ranges from the admin panel, filling in a missing `to`
// with `from` (a single day). Returns them cleaned up and sorted, or throws
// with a message for the admin.
function normalizeClosedDates(list) {
  if (!Array.isArray(list)) throw new Error('closed_dates must be a list of { from, to } dates');
  if (list.length > MAX_CLOSURES) throw new Error(`At most ${MAX_CLOSURES} closed date ranges can be saved`);
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const from = r && r.from;
    const to   = (r && r.to) || from;
    if (!isDay(from) || !isDay(to)) throw new Error('Closed dates must be real dates written as YYYY-MM-DD');
    if (to < from) throw new Error('A closure can’t end before it starts');
    if (daysBetween(from, to) >= MAX_CLOSURE_DAYS) throw new Error(`A closure can be at most ${MAX_CLOSURE_DAYS} days long`);
    if (seen.has(`${from} ${to}`)) continue;
    seen.add(`${from} ${to}`);
    out.push({ from, to });
  }
  return out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1));
}

// The store's closures in the form the insights queries take: closed ISO
// weekdays, and every closed date spelled out ('YYYY-MM-DD').
function closures(settings) {
  const dates = new Set();
  for (const { from, to } of settings.closed_dates) {
    const d = new Date(`${from}T00:00:00Z`);
    for (let day = from; day <= to; day = d.toISOString().slice(0, 10)) {
      dates.add(day);
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }
  return { days: settings.closed_days, dates: [...dates].sort() };
}

// SQL that's true when the store-local day `d` (a date, or a timestamp at
// local midnight) is open. $n is the closed weekdays and $n+1 the closed
// dates, as closures() gives them.
function openDaySql(d, n) {
  return `(EXTRACT(ISODOW FROM ${d})::int <> ALL($${n}::int[]) AND ${d}::date <> ALL($${n + 1}::date[]))`;
}

// ── "Forgot something?" ───────────────────────────────────────────────────────

const MAX_SUGGEST_CATEGORIES = 50;

// Checks the "Forgot something?" settings from the admin panel. Returns them
// cleaned up, or throws with a message for the admin. Category ids aren't
// looked up: the buy page only uses ids that still exist.
// holdout may be left out (saved before it existed): off.
function normalizeSuggestions(value) {
  if (!value || typeof value !== 'object') throw new Error('suggestions must be { together, categories, holdout }');
  const { together, categories, holdout = false } = value;
  if (typeof together !== 'boolean') throw new Error('suggestions.together must be true or false');
  if (typeof holdout !== 'boolean') throw new Error('suggestions.holdout must be true or false');
  if (!Array.isArray(categories) || !categories.every(isUuid))
    throw new Error('suggestions.categories must be a list of category ids');
  // Lower case, as Postgres writes them, or an id in capitals would never match.
  const ids = [...new Set(categories.map((id) => id.toLowerCase()))];
  if (ids.length > MAX_SUGGEST_CATEGORIES) throw new Error(`At most ${MAX_SUGGEST_CATEGORIES} categories can be suggested`);
  return { together, categories: ids, holdout };
}

// A change to the "Forgot something?" settings from the admin panel, applied
// to the saved ones: together and categories are replaced as a pair, and
// holdout on its own or with them. Whatever is left out stays as saved, so
// tapping a section doesn't undo a holdout change made on another device,
// and the other way round. Throws, like normalizeSuggestions, on a change
// that isn't one.
function mergeSuggestions(saved, change) {
  if (!change || typeof change !== 'object' || Array.isArray(change))
    throw new Error('suggestions must be { together, categories, holdout }');
  const sections = change.together !== undefined || change.categories !== undefined;
  if (!sections && change.holdout === undefined) throw new Error('suggestions must change together and categories, or holdout');
  const merged = sections ? { together: change.together, categories: change.categories, holdout: saved.holdout } : { ...saved };
  if (change.holdout !== undefined) merged.holdout = change.holdout;
  return normalizeSuggestions(merged);
}

module.exports = {
  US_TIMEZONES, initSettingsTable, getSettings, setSetting, getPrivateSetting, setPrivateSetting,
  normalizeClosedDates, closures, openDaySql, normalizeSuggestions, mergeSuggestions, MAX_SUGGEST_CATEGORIES,
};
