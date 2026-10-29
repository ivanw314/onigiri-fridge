'use strict';
const { pool } = require('./db');

// The fridges this server runs. id is the fridge's MQTT name (the DEVICE_ID
// in its firmware, used in fridge/<id>/... topics and the /buy/<id> link),
// so it can't change once a fridge is set up; name is just its label in the
// admin panel.
//
// Kept in memory as well, refreshed on every write, so the many lookups per
// request don't each hit the database. Fine while there's one server.

// Lowercase letters, digits and underscores only: the id goes into MQTT
// topics (where / + # are special), into the DEVICE_SECRET_<ID> env var name
// (no dashes there) and into 64-byte topic buffers in the firmware.
const ID_RE = /^[a-z0-9_]{1,24}$/;

// How long test mode stays on before switching itself off, so a fridge can't
// be left giving food away for test-card payments.
const TEST_MODE_MINUTES = 30;

let devices = [];   // oldest first; the first is the default fridge

async function initDevicesTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS devices (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      test_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // The fridge that existed before there was a list of them.
  const { rows } = await pool.query('SELECT COUNT(*) FROM devices');
  if (parseInt(rows[0].count, 10) === 0) {
    const id = process.env.DEVICE_ID || 'onigiri';
    await pool.query('INSERT INTO devices (id, name) VALUES ($1, $1)', [id]);
    console.log(`[DEVICES] Registered "${id}"`);
  }
  await reload();
  console.log('[DEVICES] Table ready');
}

async function reload() {
  const { rows } = await pool.query('SELECT * FROM devices ORDER BY created_at, id');
  devices = rows;
}

function listDevices() {
  return devices;
}

function getDevice(id) {
  return devices.find((d) => d.id === id) || null;
}

function getDefaultDevice() {
  return devices[0] || null;
}

function badInput(message) {
  const err = new Error(message);
  err.badInput = true;
  return err;
}

async function addDevice({ id, name }) {
  if (typeof id !== 'string' || !ID_RE.test(id))
    throw badInput('Fridge id must be 1–24 lowercase letters, digits or underscores');
  const label = typeof name === 'string' && name.trim() ? name.trim() : id;
  const { rows } = await pool.query(
    'INSERT INTO devices (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING *',
    [id, label]
  );
  if (rows.length === 0) throw badInput(`There's already a fridge called "${id}"`);
  await reload();
  return rows[0];
}

async function renameDevice(id, name) {
  if (typeof name !== 'string' || !name.trim()) throw badInput('Name is required');
  const { rows } = await pool.query('UPDATE devices SET name = $2 WHERE id = $1 RETURNING *', [id, name.trim()]);
  if (rows.length === 0) throw badInput(`No fridge called "${id}"`);
  await reload();
  return rows[0];
}

// ── Secrets ───────────────────────────────────────────────────────────────────
// Commands to a fridge are signed with its own DEVICE_SECRET_<ID> when one
// is set, so a secret read out of one fridge's chip can't open another.
// Falls back to the shared DEVICE_SECRET, which is all the first fridge has.

function secretEnvName(id) {
  return `DEVICE_SECRET_${id.toUpperCase()}`;
}

function hasOwnSecret(id) {
  return Boolean(process.env[secretEnvName(id)]);
}

function deviceSecret(id) {
  return process.env[secretEnvName(id)] || process.env.DEVICE_SECRET;
}

// ── Test mode ─────────────────────────────────────────────────────────────────
// While on, the fridge's checkouts go to Square's sandbox (see square.js).

function isTestOn(id) {
  const until = getDevice(id)?.test_until;
  return Boolean(until && until.getTime() > Date.now());
}

// Turns test mode on for TEST_MODE_MINUTES, or off when on is false.
async function setTestMode(id, on) {
  const { rows } = await pool.query(
    `UPDATE devices SET test_until = ${on ? `NOW() + INTERVAL '${TEST_MODE_MINUTES} minutes'` : 'NULL'}
     WHERE id = $1 RETURNING *`,
    [id]
  );
  await reload();
  return rows[0] ?? null;
}

// Clears test mode on fridges whose time is up. Returns their ids, so the
// caller can record it and tidy up their test checkouts.
async function expireTestModes() {
  const { rows } = await pool.query(
    'UPDATE devices SET test_until = NULL WHERE test_until <= NOW() RETURNING id'
  );
  if (rows.length > 0) await reload();
  return rows.map((r) => r.id);
}

module.exports = {
  TEST_MODE_MINUTES,
  initDevicesTable,
  listDevices,
  getDevice,
  getDefaultDevice,
  addDevice,
  renameDevice,
  hasOwnSecret,
  deviceSecret,
  isTestOn,
  setTestMode,
  expireTestModes,
};
