'use strict';
const crypto = require('crypto');
const { pool } = require('./db');

// Firmware files for over-the-air updates, served from this server rather
// than a public link. secrets.h is compiled into the firmware, so anyone who
// can download a firmware file can read the fridge's secrets out of it.
//
// The admin uploads the file in the admin panel; the fridge downloads it
// from /firmware/<token>.bin, an unguessable link that stops working after
// LINK_MINUTES. Only the latest upload is kept.

// The ESP32's app slot with the default partition table. A bigger file
// couldn't be flashed anyway.
const MAX_BYTES    = 1_310_720;
const LINK_MINUTES = 60;
// Firmware 1.1.0 and later carry "onigiri-fridge-firmware/<version>".
const TAG = 'onigiri-fridge-firmware/';
const TOKEN_RE = /^[0-9a-f]{32}$/;

async function initFirmwareTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS firmware_files (
      token       TEXT PRIMARY KEY,
      data        BYTEA NOT NULL,
      size        INTEGER NOT NULL,
      sha256      TEXT NOT NULL,
      version     TEXT,
      downloads   INTEGER NOT NULL DEFAULT 0,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at  TIMESTAMPTZ NOT NULL
    )
  `);
  await deleteExpired();
}

function deleteExpired() {
  return pool.query('DELETE FROM firmware_files WHERE expires_at <= NOW()');
}

const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;

// Checks buf is an ESP32 app image, and reads its version if it has the tag.
// Returns { version } (null for firmware older than 1.1.0) or { error }.
function inspectFirmware(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { error: 'No file received.' };
  if (buf.length > MAX_BYTES) {
    return { error: `That file is ${mb(buf.length)}, more than the fridge has room for (${mb(MAX_BYTES)}).` };
  }
  // An ESP32 app image starts with 0xE9, and its app description (magic
  // 0xABCD5432) begins right after the image and first segment headers.
  if (buf.length < 0x100 || buf[0] !== 0xE9 || buf.readUInt32LE(0x20) !== 0xABCD5432) {
    return { error: 'That isn\u2019t an ESP32 firmware file. Upload .pio/build/esp32dev/firmware.bin.' };
  }
  let version = null;
  const at = buf.indexOf(TAG);
  if (at !== -1) {
    const start = at + TAG.length;
    const end   = buf.indexOf(0, start);
    const v = buf.toString('latin1', start, end === -1 ? start : Math.min(end, start + 20));
    if (/^[0-9A-Za-z.+-]{1,20}$/.test(v)) version = v;
  }
  return { version };
}

// Replaces any earlier upload. Returns the new file's details and token.
async function saveFirmware(buf, version) {
  const token  = crypto.randomBytes(16).toString('hex');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  await pool.query('DELETE FROM firmware_files');
  const { rows } = await pool.query(
    `INSERT INTO firmware_files (token, data, size, sha256, version, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + $6 * INTERVAL '1 minute')
     RETURNING token, size, sha256, version, downloads, uploaded_at, expires_at`,
    [token, buf, buf.length, sha256, version, LINK_MINUTES]
  );
  return rows[0];
}

// The current upload's details, without the file, or null.
async function getCurrentFirmware() {
  await deleteExpired();
  const { rows } = await pool.query(
    `SELECT token, size, sha256, version, downloads, uploaded_at, expires_at
     FROM firmware_files ORDER BY uploaded_at DESC LIMIT 1`
  );
  return rows[0] || null;
}

// The file behind a link, counting the download, or null if the link is
// wrong or has expired.
async function takeFirmwareFile(token) {
  if (!TOKEN_RE.test(token)) return null;
  const { rows } = await pool.query(
    `UPDATE firmware_files SET downloads = downloads + 1
     WHERE token = $1 AND expires_at > NOW()
     RETURNING data, size, version`,
    [token]
  );
  return rows[0] || null;
}

// The link's path on this server, e.g. /firmware/<token>.bin.
const firmwarePath = (token) => `/firmware/${token}.bin`;

// The token in one of our firmware links, or null for any other URL.
function firmwareToken(url) {
  const m = /\/firmware\/([0-9a-f]{32})\.bin(?:$|[?#])/.exec(String(url || ''));
  return m ? m[1] : null;
}

// For logs and the activity log: a firmware link without its token.
function redactFirmwareUrl(url) {
  return String(url || '').replace(/\/firmware\/[0-9a-f]{32}\.bin/, '/firmware/(private link).bin');
}

module.exports = {
  MAX_BYTES, LINK_MINUTES,
  initFirmwareTable, inspectFirmware, saveFirmware, getCurrentFirmware, takeFirmwareFile,
  firmwarePath, firmwareToken, redactFirmwareUrl,
};
