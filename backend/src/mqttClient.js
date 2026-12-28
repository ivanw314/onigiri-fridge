'use strict';
const { redactFirmwareUrl } = require('./firmwareStore');
const mqtt = require('mqtt');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { v4: uuidv4 } = require('uuid');
const { logActivity } = require('./activityLog');
const { getPrivateSetting, setPrivateSetting } = require('./settingsStore');

const emitter = new EventEmitter();

// Last heartbeat timestamp per device_id → Date
const deviceHeartbeats = new Map();

// Devices whose most recent unlock came from the admin panel rather than a
// customer purchase. Door events during an admin unlock (restocking, etc.)
// aren't attributed to any order — otherwise opening the fridge shortly
// after a sale could complete that sale based on the admin's door activity.
// Cleared by the next customer unlock.
const adminUnlocks = new Set(); // device_id

const otaPending      = new Set(); // devices mid-OTA (ota_start seen, not yet back online)
const RESTART_EVENTS  = new Set(['ota_start', 'rebooting', 'wifi_updating', 'wifi_reset', 'mqtt_updating']);

// Restarts the fridge announced, kept until it's back online, so the buy
// page can say why it's unavailable instead of just "offline". One that
// takes far longer than it should stops counting: the fridge is then just
// offline.
const RESTART_REASONS = {
  rebooting: 'restarting', wifi_updating: 'restarting', mqtt_updating: 'restarting',
  ota_start: 'updating', wifi_reset: 'setup',
};
const RESTART_LIMIT_MS = { restarting: 5 * 60 * 1000, updating: 10 * 60 * 1000, setup: 30 * 60 * 1000 };
const restarts = new Map();   // device_id -> { reason, since (ms) }
const deviceWifiInfo  = new Map(); // device_id → { ssid, rssi, ts }

// ── Connections ───────────────────────────────────────────────────────────────
// Normally one connection, to the broker the fridge uses (primary). While the
// admin panel moves the fridge to another broker there's a second one, to the
// new broker (secondary): the server listens on both and sends commands
// through both until the move is done or has failed. See "Broker move".
// A connection is { cfg: { host, port, username, password, source }, client, ready }.

let primary   = null;
let secondary = null;

// The broker in the HIVEMQ_* env vars (named for the broker this started
// on), or null if one is missing. An empty port means 8883.
function envBrokerConfig() {
  const v = (name) => (process.env[name] || '').trim();
  if (!v('HIVEMQ_HOST') || !v('HIVEMQ_USERNAME') || !v('HIVEMQ_PASSWORD')) return null;
  return {
    host: v('HIVEMQ_HOST'), port: Number(v('HIVEMQ_PORT')) || 8883,
    username: v('HIVEMQ_USERNAME'), password: v('HIVEMQ_PASSWORD'), source: 'env',
  };
}

// The broker saved by the last broker move, else the env vars.
async function currentBrokerConfig() {
  const saved = await getPrivateSetting('mqtt_broker');
  if (saved) return { ...saved, source: 'admin' };
  const env = envBrokerConfig();
  if (!env) throw new Error('Missing HIVEMQ_HOST, HIVEMQ_USERNAME, or HIVEMQ_PASSWORD env vars');
  return env;
}

// Once a broker move has been saved, the env vars are only the fallback for
// a database without it. Says so in the log if they no longer match the
// broker in use, so the fallback doesn't quietly point at a dead broker.
// Names what differs; never logs a password.
function checkEnvFallback(cfg) {
  if (cfg.source !== 'admin') return;
  const env = envBrokerConfig();
  const fix = `set them to the broker in use (${cfg.host}, port ${cfg.port}, user ${cfg.username}), or the server can't connect if the saved broker is ever lost`;
  if (!env) {
    console.warn(`[MQTT] HIVEMQ_HOST, HIVEMQ_USERNAME or HIVEMQ_PASSWORD isn't set: ${fix}.`);
    return;
  }
  const diffs = [];
  if (env.host !== cfg.host)                 diffs.push(`HIVEMQ_HOST is ${env.host}`);
  if (env.port !== Number(cfg.port))         diffs.push(`HIVEMQ_PORT is ${env.port}`);
  if (env.username !== cfg.username)         diffs.push(`HIVEMQ_USERNAME is ${env.username}`);
  if (env.password !== cfg.password)         diffs.push('HIVEMQ_PASSWORD is different');
  if (diffs.length) console.warn(`[MQTT] The HIVEMQ_* env vars don't match the broker in use (${diffs.join(', ')}): ${fix}.`);
  else console.log('[MQTT] HIVEMQ_* env vars match the broker in use');
}

// Connects and subscribes to every fridge's events and status. `ready`
// resolves once subscribed; with strict it rejects if the broker refuses a
// subscription. After that mqtt.js keeps reconnecting and resubscribing.
function openBroker(cfg, { strict = false } = {}) {
  const client = mqtt.connect(`mqtts://${cfg.host}:${cfg.port}`, {
    username:           cfg.username,
    password:           cfg.password,
    clientId:           `backend-${uuidv4()}`,
    reconnectPeriod:    5000,
    connectTimeout:     10_000,
    rejectUnauthorized: true,
  });
  const conn = { cfg, client };
  client.on('message', (topic, payload, packet) => handleMessage(topic, payload, packet, conn));

  conn.ready = new Promise((resolve, reject) => {
    const fail = (err) => { clearTimeout(timer); client.end(true); reject(err); };
    const timer = setTimeout(() => fail(new Error('timed out connecting')), 15_000);
    client.once('error', fail);
    client.once('connect', () => {
      client.subscribe({ 'fridge/+/evt': { qos: 1 }, 'fridge/+/status': { qos: 0 } }, (err, granted) => {
        const refused = err || granted.some((g) => g.qos === 128);
        if (refused && strict) return fail(new Error('the broker refused its subscriptions'));
        if (refused) console.error(`[MQTT] ${cfg.host} refused a subscription`);
        clearTimeout(timer);
        client.removeListener('error', fail);
        client.on('error',     (e) => console.error(`[MQTT] ${cfg.host} error:`, e.message));
        client.on('reconnect', ()  => console.log(`[MQTT] Reconnecting to ${cfg.host}...`));
        client.on('offline',   ()  => console.warn(`[MQTT] ${cfg.host} offline`));
        resolve(conn);
      });
    });
  });
  return conn;
}

async function connectMQTT() {
  const cfg = await currentBrokerConfig();
  primary = openBroker(cfg);
  await primary.ready;
  console.log(`[MQTT] Connected to ${cfg.host}`);
  checkEnvFallback(cfg);
  resumeBrokerMove().catch((err) => console.error('[MQTT] Couldn\'t resume the broker move:', err.message));
}

// ── Incoming message handler ──────────────────────────────────────────────────

function handleMessage(topic, rawPayload, packet, conn) {
  if (conn !== primary && conn !== secondary) return;   // a connection being closed
  const viaNew = conn === secondary;
  // The new broker may hold stale retained messages (from a test, say). Only
  // what the fridge sends there during the move counts.
  if (viaNew && packet.retain) return;

  const parts = topic.split('/');
  if (parts.length !== 3 || parts[0] !== 'fridge') return;

  const [, device_id, type] = parts;

  // Status changes are recorded in the activity log here; every other device
  // event is recorded by the handler in index.js, once it has worked out
  // which order the event belongs to.
  if (type === 'status') {
    const raw = rawPayload.toString();
    if (raw === 'offline') {
      deviceHeartbeats.delete(device_id);
      logActivity({ device_id, source: 'fridge', event: 'offline' });
      console.warn(`[MQTT] Device ${device_id} went offline`);
    } else {
      // Heartbeats arrive every 30s, so only the change back to online is
      // logged — logging each one buried everything else in Railway's logs.
      const wasOffline = !deviceHeartbeats.has(device_id);
      deviceHeartbeats.set(device_id, new Date());
      restarts.delete(device_id);
      lastSeenVia.set(device_id, { conn, at: Date.now() });
      if (wasOffline) {
        const event = otaPending.delete(device_id) ? 'ota_complete' : 'online';
        logActivity({ device_id, source: 'fridge', event });
        console.log(`[MQTT] Device ${device_id} ${event === 'online' ? 'online' : 'back online after OTA'}`);
      }
      if (viaNew) onHeartbeatViaNew(device_id);
    }
    return;
  }

  if (type === 'evt') {
    const raw = rawPayload.toString();
    let event    = null;
    let order_id = null;

    let parsed = null;
    try {
      parsed   = JSON.parse(raw);
      event    = parsed.event    ?? parsed.evt ?? null;
      order_id = parsed.order_id ?? null;
    } catch {
      event = raw;
    }

    if (!event) {
      console.warn(`[MQTT] Unrecognised evt payload from ${device_id}: ${raw}`);
      return;
    }

    if (event === 'wifi_info' && parsed) {
      deviceWifiInfo.set(device_id, {
        ssid:    parsed.ssid    ?? null,
        rssi:    parsed.rssi    ?? null,
        version: parsed.version ?? null,
        ts:      new Date().toISOString(),
      });
      return; // metadata only — not shown in activity log
    }

    if (BROKER_EVENTS.has(event)) {
      onBrokerEvent(device_id, event, parsed, viaNew);
      return;
    }

    // The device restarts right after announcing these. Treat it as offline
    // now rather than once its last heartbeat goes stale (up to 90s), so
    // nobody can pay for an unlock it will never receive. (For ota_start the
    // clean disconnect also means no LWT would ever mark it offline.)
    if (RESTART_EVENTS.has(event)) {
      deviceHeartbeats.delete(device_id);
      restarts.set(device_id, { reason: RESTART_REASONS[event], since: Date.now() });
    }
    if (event === 'ota_start') otaPending.add(device_id);
    if (event === 'ota_failed') otaPending.delete(device_id);
    console.log(`[MQTT] Event from ${device_id}: ${event}`, order_id ? `(order ${order_id})` : '');
    emitter.emit('deviceEvent', { device_id, event, order_id });
  }
}

// ── Commands ──────────────────────────────────────────────────────────────────

// Signs a command and publishes it through every connected broker (two only
// during a broker move; the fridge is on one of them, and the nonce stops a
// command running twice anyway).
function sendCommand(device_id, fields, label, conns = [primary, secondary]) {
  const secret = process.env.DEVICE_SECRET;
  if (!secret) throw new Error('DEVICE_SECRET env var not set');
  const live = conns.filter((c) => c?.client.connected);
  if (!live.length) throw new Error('MQTT client not connected');

  const payload = { ...fields, nonce: uuidv4(), ts: Math.floor(Date.now() / 1000) };
  payload.sig = signPayload(payload, secret);
  const json = JSON.stringify(payload);
  for (const c of live) c.client.publish(`fridge/${device_id}/cmd`, json, { qos: 1 });
  console.log(`[MQTT] Published ${label} → ${device_id}`);
}

function publishLock(device_id) {
  sendCommand(device_id, { cmd: 'lock' }, 'lock');
}

function publishOTA(device_id, url) {
  // The log line leaves out the token of a firmware link from this server.
  sendCommand(device_id, { cmd: 'ota', url }, `OTA / ${redactFirmwareUrl(url)}`);
}

function publishUnlock(device_id, order_id) {
  _publishUnlockCmd(device_id, order_id);
  adminUnlocks.delete(device_id);
}

// Admin-panel unlock — not tied to any customer order. The firmware still
// expects an order_id in the signed command, so send a placeholder.
function publishAdminUnlock(device_id) {
  _publishUnlockCmd(device_id, `admin-${Date.now()}`);
  adminUnlocks.add(device_id);
}

function _publishUnlockCmd(device_id, order_id) {
  sendCommand(device_id, { cmd: 'unlock', order_id }, `unlock / order ${order_id}`);
}

function publishReboot(device_id) {
  sendCommand(device_id, { cmd: 'reboot' }, 'reboot');
}

function publishWifiReset(device_id) {
  sendCommand(device_id, { cmd: 'wifi_reset' }, 'wifi_reset');
}

function publishWifiUpdate(device_id, ssid, password) {
  sendCommand(device_id, { cmd: 'wifi_update', ssid, password }, `wifi_update / ssid: ${ssid}`);
}

function signPayload(payload, secret) {
  const { sig: _omit, ...rest } = payload;
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(rest).sort())
  );
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

// ── Broker move ───────────────────────────────────────────────────────────────
// 1. startBrokerMove checks the fridge's new login, connects the server's new
//    login (secondary), saves the move as pending and sends the fridge a
//    signed mqtt_update through the current broker.
// 2. The fridge reboots onto the new broker and asks to be confirmed
//    (mqtt_trial). The server answers with mqtt_confirm through the new
//    broker, which proves messages get through there both ways.
// 3. The fridge keeps the new settings and says mqtt_updated. The server
//    saves them too, makes the new connection its only one, drops the old.
// If the fridge can't connect or isn't confirmed in time, it goes back to
// the old broker by itself and says mqtt_update_failed, and the server drops
// the new connection. The pending move survives a server restart.

const MOVE_TIMEOUT_MS   = 10 * 60 * 1000;  // settle the move by then at the latest
const FRIDGE_DECIDED_MS = 6 * 60 * 1000;   // by then the fridge has kept or dropped the new broker
const BROKER_EVENTS     = new Set(['mqtt_trial', 'mqtt_updated', 'mqtt_update_failed']);
const ACTIVE_STATES     = new Set(['testing', 'waiting', 'confirming']);

// { device_id, host, port, state: testing|waiting|confirming|done|failed,
//   started_at, finished_at, error }
let move = null;
let moveTimer = null;
let lastConfirmAt = 0;
const lastSeenVia = new Map(); // device_id → { conn, at } of its latest heartbeat

const moveActive = () => !!move && ACTIVE_STATES.has(move.state);
const now = () => new Date().toISOString();
const moveError = (message, status) => Object.assign(new Error(message), { status });

// Logs in with the fridge's new login and subscribes to its command topic,
// then leaves: a wrong password or missing permission shows up here, before
// the fridge goes anywhere.
function testFridgeLogin(cfg, device_id) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(`mqtts://${cfg.host}:${cfg.port}`, {
      username:           cfg.username,
      password:           cfg.password,
      clientId:           `${device_id}-check-${uuidv4().slice(0, 8)}`,
      reconnectPeriod:    0,
      connectTimeout:     10_000,
      rejectUnauthorized: true,
    });
    const done = (err) => { clearTimeout(timer); client.end(true); if (err) reject(err); else resolve(); };
    const timer = setTimeout(() => done(new Error('timed out connecting')), 15_000);
    client.once('error', done);
    client.once('connect', () => {
      client.subscribe(`fridge/${device_id}/cmd`, { qos: 0 }, (err, granted) => {
        if (err || !granted?.length || granted[0].qos === 128) {
          return done(new Error(`not allowed to subscribe to fridge/${device_id}/cmd`));
        }
        done();
      });
    });
  });
}

async function startBrokerMove({ device_id, host, port, backend, fridge }) {
  if (moveActive()) throw moveError('A broker move is already under way', 409);
  if (host === primary.cfg.host && port === primary.cfg.port) {
    throw moveError('The server is already using that broker', 400);
  }
  const target = { host, port, username: backend.username, password: backend.password };
  move = { device_id, host, port, state: 'testing', started_at: now() };

  try {
    await testFridgeLogin({ host, port, ...fridge }, device_id)
      .catch((err) => { throw new Error(`Fridge login: ${err.message}`); });
    secondary = openBroker(target, { strict: true });
    await secondary.ready.catch((err) => { throw new Error(`Server login: ${err.message}`); });
    await setPrivateSetting('mqtt_broker_pending', { device_id, target, started_at: move.started_at });
    sendCommand(device_id, { cmd: 'mqtt_update', host, port, user: fridge.username, pass: fridge.password },
      `mqtt_update / ${host}:${port}`, [primary]);
  } catch (err) {
    await failMove(err.message);
    throw moveError(err.message, 400);
  }
  move.state = 'waiting';
  armMoveTimer();
  return getBrokerStatus();
}

// Picks up a move the server restarted in the middle of.
async function resumeBrokerMove() {
  const pending = await getPrivateSetting('mqtt_broker_pending');
  if (!pending) return;
  const { device_id, target, started_at } = pending;
  move = { device_id, host: target.host, port: target.port, state: 'waiting', started_at };
  secondary = openBroker(target, { strict: true });
  try {
    await secondary.ready;
  } catch (err) {
    return failMove(`Server login: ${err.message}`);
  }
  console.log(`[MQTT] Resumed the move to ${target.host}`);
  armMoveTimer();
}

// At the deadline, wherever the fridge was last heard from decides it. (At
// least a minute, so a resumed move gets a heartbeat's worth of time.)
function armMoveTimer() {
  clearTimeout(moveTimer);
  const left = Date.parse(move.started_at) + MOVE_TIMEOUT_MS - Date.now();
  moveTimer = setTimeout(() => {
    const seen = lastSeenVia.get(move.device_id);
    if (secondary && seen?.conn === secondary && Date.now() - seen.at < 90_000) finishMove();
    else failMove('No answer from the fridge');
  }, Math.max(60_000, left));
}

function confirmFridge(force) {
  if (!force && Date.now() - lastConfirmAt < 10_000) return;
  lastConfirmAt = Date.now();
  try {
    sendCommand(move.device_id, { cmd: 'mqtt_confirm' }, 'mqtt_confirm', [secondary]);
  } catch (err) {
    console.error('[MQTT] Couldn\'t confirm the new broker:', err.message);
  }
}

// A heartbeat on the new broker during a move. mqtt_trial normally asks for
// the confirmation; this also covers one missed across a server restart.
function onHeartbeatViaNew(device_id) {
  if (!moveActive() || device_id !== move.device_id) return;
  if (Date.now() - Date.parse(move.started_at) >= FRIDGE_DECIDED_MS) return finishMove();
  confirmFridge(false);
}

function onBrokerEvent(device_id, event, parsed, viaNew) {
  const detail = event === 'mqtt_update_failed' ? { reason: parsed?.reason ?? null } : null;
  logActivity({ device_id, source: 'fridge', event, detail });
  console.log(`[MQTT] Event from ${device_id}: ${event}`, detail?.reason ?? '');
  if (!moveActive() || device_id !== move.device_id) return;

  if (event === 'mqtt_trial' && viaNew) {
    move.state = 'confirming';
    confirmFridge(true);
  } else if (event === 'mqtt_updated' && viaNew) {
    finishMove();
  } else if (event === 'mqtt_update_failed') {
    failMove(`the fridge couldn't use it (${detail.reason || 'no reason given'})`);
  }
}

async function finishMove() {
  if (!moveActive() || !secondary) return;
  clearTimeout(moveTimer);
  const { device_id, host, port } = move;
  move = { ...move, state: 'done', finished_at: now() };
  const old = primary;
  primary   = secondary;
  secondary = null;
  primary.cfg = { ...primary.cfg, source: 'admin' };
  old.client.end(true);

  // The fridge has already moved, so the server follows it even if saving
  // fails; the pending move then gets finished again after a restart.
  try {
    const { source: _omit, ...saved } = primary.cfg;
    await setPrivateSetting('mqtt_broker', saved);
    await setPrivateSetting('mqtt_broker_pending', null);
    checkEnvFallback(primary.cfg);
  } catch (err) {
    console.error('[MQTT] Couldn\'t save the new broker:', err.message);
  }
  logActivity({ device_id, source: 'server', event: 'broker_moved', detail: { host, port } });
  console.log(`[MQTT] Moved to ${host}`);
}

async function failMove(error) {
  if (!moveActive()) return;
  clearTimeout(moveTimer);
  if (secondary) { secondary.client.end(true); secondary = null; }
  const { device_id, host, port } = move;
  move = { ...move, state: 'failed', error, finished_at: now() };
  try {
    await setPrivateSetting('mqtt_broker_pending', null);
  } catch (err) {
    console.error('[MQTT] Couldn\'t clear the pending broker move:', err.message);
  }
  logActivity({ device_id, source: 'server', event: 'broker_move_failed', detail: { host, port, error } });
  console.log(`[MQTT] Move to ${host} failed: ${error}`);
}

function getBrokerStatus() {
  const cfg = primary?.cfg;
  return {
    host:      cfg?.host ?? null,
    port:      cfg?.port ?? null,
    source:    cfg?.source ?? null,
    connected: !!primary?.client.connected,
    move:      move && {
      state: move.state, host: move.host, port: move.port,
      started_at: move.started_at, finished_at: move.finished_at ?? null, error: move.error ?? null,
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getDeviceLastSeen(device_id) {
  return deviceHeartbeats.get(device_id) || null;
}

function getDeviceWifiInfo(device_id) {
  return deviceWifiInfo.get(device_id) || null;
}

// The restart a fridge announced and hasn't come back from yet:
// { reason: restarting | updating | setup, since }, or null.
function getRestartInfo(device_id) {
  const r = restarts.get(device_id);
  if (!r) return null;
  if (Date.now() - r.since > RESTART_LIMIT_MS[r.reason]) {
    restarts.delete(device_id);
    return null;
  }
  return { reason: r.reason, since: new Date(r.since).toISOString() };
}

function isDeviceOnline(device_id, maxAgeMs = 90_000) {
  const last = deviceHeartbeats.get(device_id);
  if (!last) return false;
  return Date.now() - last.getTime() < maxAgeMs;
}

function isAdminUnlockActive(device_id) {
  return adminUnlocks.has(device_id);
}

module.exports = {
  connectMQTT,
  publishUnlock,
  publishAdminUnlock,
  publishLock,
  publishOTA,
  publishReboot,
  publishWifiReset,
  publishWifiUpdate,
  startBrokerMove,
  getBrokerStatus,
  isDeviceOnline,
  getRestartInfo,
  getDeviceLastSeen,
  getDeviceWifiInfo,
  isAdminUnlockActive,
  emitter,
};
