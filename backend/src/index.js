'use strict';
require('dotenv').config();

const express = require('express');
const { connectMQTT, emitter, isAdminUnlockActive } = require('./mqttClient');
const {
  initDB, getOrder, updateOrder, expireStalePendingOrders,
  getInProgressOrderForDevice, markDoorOpened, completeOrderIfDoorOpened, completeStaleDispensingOrders,
  cancelPendingTestOrders,
} = require('./orderStore');
const { initItemsTable, restoreStockForItems } = require('./itemStore');
const { initSettingsTable } = require('./settingsStore');
const { initDevicesTable, expireTestModes } = require('./deviceStore');
const { initActivityTable, logActivity } = require('./activityLog');
const { initWeatherTable, refreshWeather } = require('./weather');
const { initFirmwareTable } = require('./firmwareStore');
const { initSuggestionTable } = require('./suggestionLog');
const { createRefund } = require('./square');

const app = express();

// Save raw body for Square webhook HMAC verification before JSON parsing consumes it
app.use(
  express.json({
    verify: (_req, _res, buf) => { _req.rawBody = buf; },
  })
);

app.use('/buy',           require('./routes/buy'));
app.use('/thank-you',     require('./routes/thankyou'));
app.use('/api/checkout',  require('./routes/checkout'));
app.use('/api/orders',    require('./routes/orders'));
app.use('/webhooks',      require('./routes/webhook'));
app.use('/admin',         require('./routes/admin'));
app.use('/firmware',      require('./routes/firmware'));

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

// ── Device event handler ──────────────────────────────────────────────────────
// The MQTT client emits 'deviceEvent' whenever the ESP32 publishes to .../evt.
emitter.on('deviceEvent', async ({ device_id, event, order_id: eventOrderId }) => {
  try {
    // Events during an admin-panel unlock belong to no order.
    const adminUnlock = isAdminUnlockActive(device_id);
    let order_id = eventOrderId;
    if (!order_id && !adminUnlock) {
      order_id = (await getInProgressOrderForDevice(device_id))?.id;
    }
    // Recorded even when no order matches, so door activity outside a sale
    // still shows in the admin panel's activity log.
    await logActivity({
      order_id, device_id, source: 'fridge', event,
      detail: !order_id && adminUnlock ? { admin_unlock: true } : null,
    });
    if (!order_id) return;

    const order = await getOrder(order_id);
    if (!order) return;

    switch (event) {
      case 'unlocked':
        await updateOrder(order_id, { status: 'dispensing' });
        break;
      case 'door_open':
        console.log(`[EVT] ${device_id} / ${order_id}: ${event}`);
        await markDoorOpened(order_id);
        break;
      case 'door_closed':
        // A close while unlocked means the door was opened, even if the
        // door_open message itself never arrived.
        await markDoorOpened(order_id);
        await completeOrderIfDoorOpened(order_id);
        break;
      case 'locked':
      case 'relocked':
        // Backup for a lost door_closed. The fridge also relocks after an
        // unlock timeout or a forced lock, so this only completes the order
        // if the door was actually opened.
        await completeOrderIfDoorOpened(order_id);
        break;
      case 'unlock_timeout': {
        console.warn(`[EVT] Unlock timeout for order ${order_id} — refund needed`);
        await updateOrder(order_id, { status: 'timed_out' });
        // A test order never took stock, so there's none to give back.
        const stockLines = order.sandbox ? [] : order.items.filter((it) => it.item_id).map((it) => ({ item_id: it.item_id, quantity: it.quantity }));
        if (stockLines.length > 0) await restoreStockForItems(stockLines);
        const payment_id = order.square_payment_id;
        if (payment_id) {
          try {
            // total_cents is the amount Square actually charged (includes
            // tax); fall back to the pre-tax item sum only for orders that
            // predate that column being populated.
            const amount_cents = order.total_cents ?? order.items.reduce((sum, it) => sum + it.quantity * it.unit_price_cents, 0);
            await createRefund({ payment_id, order_id, device_id, amount_cents, sandbox: order.sandbox });
            console.log(`[REFUND] Square refund issued for order ${order_id}`);
          } catch (err) {
            console.error(`[REFUND] Square refund failed for order ${order_id}:`, err.message);
          }
        } else {
          console.warn(`[REFUND] No payment_id for order ${order_id} — skipping Square refund`);
        }
        break;
      }
      default:
        // door_open, auth_failed, etc. — log but don't change order state
        console.log(`[EVT] ${device_id} / ${order_id}: ${event}`);
    }
  } catch (err) {
    console.error('[EVT] Error handling device event:', err.message);
  }
});

// Test mode switches itself off after a while. Recorded here, since nothing
// else notices, and any test checkout still open is cancelled so it doesn't
// hold the fridge for real customers.
async function endExpiredTestModes() {
  for (const device_id of await expireTestModes()) {
    console.log(`[DEVICES] Test mode ended for ${device_id}`);
    await logActivity({ device_id, source: 'server', event: 'test_mode_off', detail: { expired: true } });
    await cancelPendingTestOrders(device_id);
  }
}

// Last-resort guard: Express 4 doesn't catch errors thrown from async route
// handlers, and Node exits on an unhandled rejection by default. One bad
// request used to take the whole server down mid-sale; log it and keep
// serving instead.
process.on('unhandledRejection', (err) => {
  console.error('[SERVER] Unhandled rejection:', err);
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

async function start() {
  await initDB();
  await initSettingsTable();
  await initDevicesTable();
  await initItemsTable();
  await initActivityTable();
  await initWeatherTable();
  await initFirmwareTable();
  await initSuggestionTable();
  // A restart loses in-memory state (which unlock came from the admin panel,
  // the device's last heartbeat), so mark it on the timeline.
  await logActivity({ source: 'server', event: 'started' });
  await connectMQTT();

  // Sweep abandoned pending orders (checkout started, never paid) over to
  // 'timed_out' so they don't sit as 'pending' forever in the dashboard,
  // complete dispensing orders whose door-close message was lost, and switch
  // off test mode once its time is up.
  setInterval(() => {
    endExpiredTestModes().catch((err) => {
      console.error('[DEVICES] Failed to end expired test modes:', err.message);
    });
    expireStalePendingOrders().catch((err) => {
      console.error('[ORDER] Failed to expire stale pending orders:', err.message);
    });
    completeStaleDispensingOrders().catch((err) => {
      console.error('[ORDER] Failed to complete stale dispensing orders:', err.message);
    });
  }, 30 * 1000);

  // Forecast, plus any finished day's weather not yet recorded. Does nothing
  // until a location is set in the admin panel.
  refreshWeather();
  setInterval(refreshWeather, 60 * 60 * 1000);

  app.listen(PORT, () => console.log(`[SERVER] Listening on port ${PORT}`));
}

start().catch((err) => {
  console.error('[SERVER] Fatal startup error:', err);
  process.exit(1);
});
