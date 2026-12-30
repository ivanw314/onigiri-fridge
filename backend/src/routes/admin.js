'use strict';
const { Router, raw } = require('express');
const {
  publishOTA, publishLock, publishAdminUnlock, publishReboot, publishWifiUpdate, publishWifiReset,
  isDeviceOnline, getDeviceLastSeen, getDeviceWifiInfo, startBrokerMove, getBrokerStatus,
} = require('../mqttClient');
const { logActivity, getOrderActivity, getRecentActivity } = require('../activityLog');
const {
  getRecentOrders, getOrderStats, getInsights, getOrder, updateOrder, deleteOrder, deleteAllOrders, deleteTestOrders,
  getActiveOrderForDevice, getInProgressOrderForDevice, cancelPendingTestOrders,
} = require('../orderStore');
const {
  getAllItems, getItem, createItem, updateItem, deleteItem, itemHasOrders, adjustStock,
  getCategories, getCategory, createCategory, renameCategory, moveCategory, deleteCategory,
} = require('../itemStore');
const { createRefund, sandboxConfigured, sandboxWebhookUrl } = require('../square');
const { getDevice, isTestOn, setTestMode, TEST_MODE_MINUTES, getPause, setPaused, PAUSE_NOTE_MAX } = require('../deviceStore');
const { US_TIMEZONES, getSettings, setSetting, normalizeClosedDates, closures, mergeSuggestions } = require('../settingsStore');
const { setLocation, getWeatherInsights } = require('../weather');
const { SIGNIFICANT } = require('../stats');
const { getSuggestionInsights, HOLDOUT_SHARE } = require('../suggestionLog');
const {
  MAX_BYTES: FIRMWARE_MAX_BYTES, LINK_MINUTES: FIRMWARE_LINK_MINUTES,
  inspectFirmware, saveFirmware, getCurrentFirmware, firmwarePath, firmwareToken, redactFirmwareUrl,
} = require('../firmwareStore');

const DEVICE_ID = () => process.env.DEVICE_ID || 'onigiri';

const router = Router();

function requireAdmin(req, res, next) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) return res.status(500).json({ error: 'ADMIN_SECRET not configured' });
  const auth = req.headers['authorization'] || '';
  if (auth !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ── PWA assets ────────────────────────────────────────────────────────────────

router.get('/manifest.json', (req, res) => {
  res.json({
    name: 'Fridge Admin',
    short_name: 'Fridge',
    start_url: '/admin',
    scope: '/admin',
    display: 'standalone',
    background_color: '#f4f4ef',
    theme_color: '#111111',
    icons: [{ src: '/admin/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
  });
});

router.get('/icon.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.send(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
    '<rect width="100" height="100" rx="22" fill="#111"/>' +
    '<text x="50" y="70" font-family="system-ui,-apple-system,sans-serif" ' +
    'font-size="56" font-weight="700" text-anchor="middle" fill="#fff">F</text>' +
    '</svg>'
  );
});

// ── HTML page ─────────────────────────────────────────────────────────────────

router.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Fridge Admin</title>
  <meta name="theme-color" content="#111111">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="Fridge Admin">
  <link rel="manifest" href="/admin/manifest.json">
  <link rel="apple-touch-icon" href="/admin/icon.svg">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    [hidden] { display: none !important; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #f4f4ef; color: #111; min-height: 100dvh; }
    #login     { display: none; align-items: center; justify-content: center; min-height: 100dvh; padding: 1.5rem; }
    /* App shell: header, scrolling content, tab bar stacked to fill the
       screen. Nothing is position: fixed, because iOS Safari shifts fixed
       bars around while its toolbar resizes and during overscroll bounce. */
    #dashboard { display: none; flex-direction: column; height: 100vh; height: 100dvh; }
    #scroller  { flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior-y: contain; }
    .wrap { max-width: 480px; margin: 0 auto; }
    .content { padding: 1rem 1rem 1.5rem; }
    .tab { display: flex; flex-direction: column; gap: 1rem; }
    .card { background: #fff; border-radius: 20px; padding: 1.75rem 1.5rem; box-shadow: 0 4px 24px rgba(0,0,0,0.07); }
    #login .card { max-width: 340px; width: 100%; text-align: center; }
    .emoji { font-size: 2.5rem; margin-bottom: 0.75rem; }
    h1 { font-size: 1.4rem; font-weight: 700; margin-bottom: 1.25rem; }
    h2 { font-size: 1rem; font-weight: 600; margin-bottom: 1rem; color: #333; }
    .card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 1rem; }
    .card-head h2 { margin-bottom: 0; }
    .link { color: #555; font-size: 0.85rem; font-weight: 600; text-decoration: none; }
    input, select {
      width: 100%; border: 1.5px solid #e0e0e0; border-radius: 10px;
      padding: 0.75rem; font-size: 0.95rem; margin-bottom: 0.75rem; font-family: inherit;
    }
    select { background: #fff; color: #111; }
    input:focus, select:focus { outline: none; border-color: #999; }
    .field-label { display: block; font-size: 0.85rem; color: #666; margin-bottom: 0.4rem; }
    button {
      background: #111; color: #fff; border: none; border-radius: 12px;
      padding: 0.85rem 1rem; font-size: 0.95rem; font-weight: 600;
      cursor: pointer; width: 100%; transition: opacity 0.15s; font-family: inherit;
      -webkit-tap-highlight-color: transparent;
    }
    button:hover:not(:disabled) { opacity: 0.8; }
    button:disabled { background: #ccc; cursor: not-allowed; }
    button.secondary { background: #fff; color: #111; border: 1.5px solid #e0e0e0; }
    button.secondary:disabled { background: #fff; color: #aaa; border-color: #e0e0e0; }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 0 0.6rem; }
    .msg { font-size: 0.85rem; margin-top: 0.6rem; }
    .msg:empty { margin-top: 0; }
    .msg.ok  { color: #1a7a1a; }
    .msg.err { color: #c00; }
    .empty { color: #999; font-size: 0.85rem; }
    .hint { font-size: 0.78rem; color: #999; margin-bottom: 0.6rem; }
    .num { color: #666; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .status-main { font-weight: 600; font-size: 0.95rem; }
    .status-sub  { font-size: 0.78rem; color: #999; margin-top: 0.15rem; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #ccc; flex-shrink: 0; }
    .dot.online  { background: #1a7a1a; }
    .dot.offline { background: #c00; }
    .icon-btn {
      background: #fff; color: #111; border: 1.5px solid #e0e0e0; border-radius: 10px;
      width: 2.1rem; height: 2.1rem; padding: 0; font-size: 1rem; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      transition: opacity 0.15s; flex-shrink: 0;
    }
    .icon-btn:hover { opacity: 0.7; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .spinning { animation: spin 0.5s linear; }
    .sm-btn {
      width: auto; padding: 0.5rem 0.8rem; font-size: 0.8rem; border-radius: 8px; font-weight: 600;
      background: #fff; color: #111; border: 1px solid #e0e0e0;
    }
    .sm-btn:hover:not(:disabled)         { opacity: 1; background: #f5f5f5; }
    .sm-btn:disabled                     { background: #fff; color: #ccc; border-color: #eee; }
    .sm-btn.primary                      { background: #111; color: #fff; border-color: #111; }
    .sm-btn.primary:hover:not(:disabled) { background: #111; opacity: 0.8; }
    .sm-btn.primary:disabled             { background: #ccc; border-color: #ccc; color: #fff; }
    .sm-btn.danger                       { color: #c00; border-color: #f5c0c0; }
    .sm-btn.danger:hover:not(:disabled)  { background: #fef0f0; }
    .sm-btn.good                         { color: #1a7a1a; border-color: #bfe3bf; }
    .sm-btn.good:hover:not(:disabled)    { background: #eef8ee; }
    .kv { display: grid; grid-template-columns: auto 1fr; gap: 0.35rem 1rem; font-size: 0.85rem; }
    .kv dt { color: #999; }
    .kv dd { min-width: 0; overflow-wrap: anywhere; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.74rem; }

    /* Header (every tab) and bottom tab bar */
    .topbar {
      flex-shrink: 0; background: #f4f4ef;
      border-bottom: 1px solid #e6e6df; padding: calc(env(safe-area-inset-top) + 0.6rem) 1rem 0.6rem;
    }
    .topbar-inner { display: flex; align-items: center; gap: 0.6rem; }
    .topbar-text  { flex: 1; min-width: 0; }
    .tabbar { flex-shrink: 0; background: #fff; border-top: 1px solid #e6e6df; padding-bottom: env(safe-area-inset-bottom); }
    .tabbar-inner { display: grid; grid-template-columns: repeat(5, 1fr); }
    .tab-btn {
      position: relative; background: none; color: #999; border-radius: 0;
      padding: 0.55rem 0 0.5rem; display: flex; flex-direction: column; align-items: center; gap: 0.2rem;
      font-size: 0.68rem; font-weight: 600;
    }
    .tab-btn svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .tab-btn.active, .tab-btn:hover:not(:disabled) { color: #111; opacity: 1; }
    .tab-dot {
      position: absolute; top: 0.4rem; left: calc(50% + 7px); width: 8px; height: 8px;
      border-radius: 50%; background: #c00; border: 2px solid #fff; box-sizing: content-box;
    }

    /* Home: sales */
    .hero { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; margin-bottom: 1.25rem; }
    .hero-num   { font-size: 2.2rem; font-weight: 700; line-height: 1; letter-spacing: -0.01em; }
    .hero-side  { text-align: right; }
    .stat-num   { font-size: 1.4rem; font-weight: 700; line-height: 1; }
    .stat-label { font-size: 0.72rem; color: #999; margin-top: 0.3rem; text-transform: uppercase; letter-spacing: 0.03em; }
    .week-readout { font-size: 0.8rem; color: #666; margin-bottom: 0.5rem; min-height: 1.2em; }
    .week { display: grid; gap: 2px; }
    .wk-col {
      background: none; color: #999; padding: 0; border-radius: 6px;
      display: flex; flex-direction: column; align-items: center; gap: 0.35rem;
      font-size: 0.68rem; font-weight: 500;
    }
    .wk-col:hover:not(:disabled) { opacity: 1; }
    .wk-plot { width: 100%; height: 72px; display: flex; align-items: flex-end; justify-content: center; border-bottom: 1px solid #e6e6df; }
    .wk-bar  { width: 100%; max-width: 24px; background: #94948c; border-radius: 4px 4px 0 0; }
    .wk-col.hl .wk-bar { background: #111; }
    .wk-col.sel { color: #111; font-weight: 700; }
    .wk-col.sel:not(.hl) .wk-bar { background: #4f4f4a; }
    .wk-label { white-space: nowrap; }
    .by-item { list-style: none; margin-top: 1rem; padding-top: 0.75rem; border-top: 1px solid #f0f0f0; display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.85rem; }
    .by-item li { display: flex; justify-content: space-between; gap: 1rem; }
    .all-time { margin-top: 0.75rem; }

    /* Home: restock */
    .restock-row {
      display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
      background: none; color: #111; border-radius: 0; padding: 0.6rem 0; border-top: 1px solid #f0f0f0;
      font-weight: 500; font-size: 0.9rem; text-align: left;
    }
    .restock-row:first-child { border-top: none; padding-top: 0; }
    .restock-left     { font-size: 0.8rem; font-weight: 600; color: #b45309; white-space: nowrap; }
    .restock-left.oos { color: #c00; }

    /* Insights */
    .seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; padding: 3px; background: #e8e8e1; border-radius: 12px; }
    .seg button {
      background: none; color: #666; border-radius: 9px; padding: 0.5rem 0; font-size: 0.88rem; font-weight: 600;
    }
    .seg button:hover:not(:disabled) { opacity: 1; color: #111; }
    .seg button[aria-pressed="true"] { background: #fff; color: #111; box-shadow: 0 1px 3px rgba(0,0,0,0.12); }
    #insightsTab[data-view="sales"]   [data-view]:not([data-view="sales"]),
    #insightsTab[data-view="stock"]   [data-view]:not([data-view="stock"]),
    #insightsTab[data-view="weather"] [data-view]:not([data-view="weather"]),
    #deviceTab[data-view="fridge"]    [data-view]:not([data-view="fridge"]),
    #deviceTab[data-view="store"]     [data-view]:not([data-view="store"]),
    #deviceTab[data-view="activity"]  [data-view]:not([data-view="activity"]) { display: none; }
    .range-bar { display: flex; flex-direction: column; gap: 0.5rem; }
    .range-bar .chips { margin-bottom: 0; }
    .range-bar input { margin-bottom: 0; }
    .range-label { font-size: 0.85rem; font-weight: 600; color: #555; }
    .range-bar .msg { margin: 0; }
    .range-bar .msg:empty, .range-label:empty { display: none; }
    .sig { margin-left: 1px; }
    .tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.1rem 0.75rem; }
    .tile-num { font-size: 1.2rem; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .tile-delta { font-size: 0.72rem; font-weight: 600; color: #999; margin-top: 0.2rem; font-variant-numeric: tabular-nums; }
    .tile-delta.up   { color: #1a7a1a; }
    .tile-delta.down { color: #c00; }
    .ins-notes:not(:empty) { display: flex; flex-direction: column; gap: 0.25rem; margin-top: 1rem; }
    .ins-notes .hint { margin: 0; }
    .chart-heading { margin-top: 1.5rem; }
    .top-list { list-style: none; display: flex; flex-direction: column; gap: 0.8rem; font-size: 0.88rem; }
    .top-head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.75rem; }
    .top-rank { display: inline-block; min-width: 1rem; color: #999; font-weight: 600; }
    .share { height: 6px; margin-top: 0.35rem; background: #f0f0eb; border-radius: 4px; overflow: hidden; }
    .share span { display: block; height: 100%; background: #94948c; border-radius: 0 4px 4px 0; }
    .share.first span { background: #111; }
    #pairsBox { margin-top: 1.5rem; }
    #pairsBox .by-item { margin-top: 0; padding-top: 0; border-top: none; }
    .sg-star { color: #f5b400; }
    .ho-grid { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; font-size: 0.88rem; }
    .ho-grid > span { padding: 0.45rem 0 0.45rem 1rem; border-top: 1px solid #f0f0f0; text-align: right; font-variant-numeric: tabular-nums; }
    .ho-grid > .ho-label { padding-left: 0; text-align: left; overflow-wrap: anywhere; }
    .ho-grid > .ho-head { border-top: none; padding-top: 0; font-size: 0.72rem; font-weight: 600; color: #999; }
    .tiles > .empty { grid-column: 1 / -1; }
    .tile-sub { font-size: 0.72rem; color: #999; margin-top: 0.2rem; font-variant-numeric: tabular-nums; }
    #sgItems { margin-top: 0; padding-top: 0; border-top: none; }
    .fc-row { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.6rem 0; border-top: 1px solid #f0f0f0; }
    .fc-row:first-child { border-top: none; padding-top: 0; }
    .fc-name { font-weight: 600; font-size: 0.9rem; }
    .fc-eta { font-size: 0.82rem; font-weight: 600; white-space: nowrap; }
    .fc-eta.low   { color: #b45309; }
    .fc-eta.oos   { color: #c00; }
    .fc-eta.muted { color: #999; font-weight: 500; }
    .wx-list { list-style: none; display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.88rem; }
    .wx-list li { display: flex; justify-content: space-between; gap: 1rem; }
    .wx-verdict { font-weight: 600; font-size: 0.9rem; margin-top: 0.75rem; }
    .wx-sub     { font-size: 0.83rem; color: #555; margin-top: 0.35rem; }
    .wx-recent  { list-style: none; font-size: 0.85rem; }
    .wx-recent li { display: grid; grid-template-columns: 1fr 4.5rem 5rem; gap: 0.5rem; align-items: center; padding: 0.4rem 0; border-top: 1px solid #f0f0f0; }
    .wx-recent li:first-child { border-top: none; padding-top: 0; }
    .wx-recent .num { text-align: right; }
    .wx-none { color: #bbb; font-size: 0.78rem; }
    .wx-items { display: grid; grid-template-columns: 1fr 3.75rem 3.75rem; gap: 0.5rem; align-items: center; padding: 0.45rem 0; border-top: 1px solid #f0f0f0; font-size: 0.88rem; }
    .wx-items > span + span { text-align: right; }
    .wx-items.head { border-top: none; padding-top: 0; font-size: 0.72rem; font-weight: 600; color: #999; }
    .chg      { font-weight: 600; color: #999; font-variant-numeric: tabular-nums; }
    .chg.up   { color: #1a7a1a; }
    .chg.down { color: #c00; }
    .wx-strip { display: grid; grid-template-columns: repeat(5, 1fr); gap: 0.3rem; }
    .wx-note  { color: #1a5cbf; }
    .wx-day { display: flex; flex-direction: column; align-items: center; gap: 0.05rem; padding: 0.45rem 0; border-radius: 10px; background: #f6f6f1; font-size: 0.72rem; }
    .wx-day.closed { opacity: 0.45; }
    .wx-day b    { font-size: 0.72rem; color: #555; }
    .wx-icon     { font-size: 1.3rem; line-height: 1.35; }
    .wx-temp     { font-weight: 700; font-size: 0.88rem; }
    .wx-rain     { font-weight: 600; color: #1a5cbf; }
    .wx-rain.dry { font-weight: 500; color: #aaa; }
    #wxNote:empty { display: none; }
    .wx-place { font-weight: 600; font-size: 0.9rem; margin-bottom: 0.75rem; }
    .wx-zip   { display: flex; gap: 0.4rem; margin-bottom: 0.6rem; }
    .wx-zip input { flex: 1; min-width: 0; margin: 0; }
    input[type="date"] { -webkit-appearance: none; appearance: none; background: #fff; color: #111; min-height: 2.9rem; }
    input[type="date"]::-webkit-date-and-time-value { text-align: left; }
    .closed-list .fc-row.past { opacity: 0.55; }
    .closed-list:empty { display: none; }
    .closed-list + .closed-range { margin-top: 0.75rem; }
    .closed-range > div { min-width: 0; }

    /* Orders */
    .chips { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.5rem; }
    .chip {
      width: auto; background: #fff; color: #555; border: 1.5px solid #e0e0e0; border-radius: 999px;
      padding: 0.35rem 0.8rem; font-size: 0.8rem; font-weight: 600;
    }
    .chip.active { background: #111; color: #fff; border-color: #111; }
    .order { border-top: 1px solid #f0f0f0; }
    .order:first-child { border-top: none; }
    .order-toggle {
      display: block; width: 100%; background: none; color: inherit; border-radius: 0;
      padding: 0.7rem 0; text-align: left; font-weight: 400; font-size: inherit;
    }
    .order-top   { display: flex; align-items: center; gap: 0.5rem; }
    .order-total { font-weight: 700; font-size: 0.95rem; font-variant-numeric: tabular-nums; }
    .order-time  { margin-left: auto; color: #999; font-size: 0.78rem; white-space: nowrap; }
    .order-chev  { color: #bbb; font-size: 1rem; line-height: 1; transition: transform 0.15s; }
    .order.open .order-chev { transform: rotate(90deg); }
    .order-items { display: block; margin-top: 0.25rem; font-size: 0.83rem; color: #555; }
    .order-details { padding: 0 0 0.9rem; font-size: 0.83rem; }
    .order-lines { list-style: none; display: flex; flex-direction: column; gap: 0.2rem; margin-bottom: 0.75rem; }
    .order-lines li { display: flex; justify-content: space-between; gap: 1rem; }
    .order-lines .tax { color: #999; }
    .order-actions { display: flex; gap: 0.5rem; margin-top: 0.85rem; }
    .timeline-head { color: #999; margin: 0.85rem 0 0.4rem; }
    .timeline { list-style: none; display: flex; flex-direction: column; gap: 0.3rem; }
    .timeline li { display: flex; align-items: flex-start; gap: 0.5rem; }
    .timeline .event-dot { margin-top: 0.4em; }
    .badge {
      display: inline-block; padding: 0.15rem 0.55rem;
      border-radius: 6px; font-size: 0.75rem; font-weight: 600; white-space: nowrap;
    }
    .badge.complete   { background: #e6f4e6; color: #1a7a1a; }
    .badge.dispensing,
    .badge.paid       { background: #e8f0fe; color: #1a5cbf; }
    .badge.pending,
    .badge.cancelled  { background: #f5f5f5; color: #666; }
    .badge.timed_out,
    .badge.refunded   { background: #fde8e8; color: #c00; }
    .badge.test,
    .test-pill        { background: #fff4d6; color: #6b4e00; }
    .test-pill {
      border-radius: 999px; padding: 0.25rem 0.6rem; font-size: 0.72rem; font-weight: 700;
      white-space: nowrap; flex-shrink: 0; text-decoration: none;
    }
    .test-state { font-weight: 600; font-size: 0.92rem; color: #999; }
    .test-state.on { color: #6b4e00; }
    .paused-pill, .test-state.paused { color: #c00; }
    .paused-pill { background: #fde8e8; }
    #loadMoreBtn { margin-top: 0.75rem; }

    /* Items */
    .item-group + .item-group { margin-top: 1.5rem; }
    .item-group-heading {
      font-size: 0.72rem; font-weight: 700; color: #999; margin-bottom: 0.6rem;
      text-transform: uppercase; letter-spacing: 0.05em;
    }
    .item-row { border-top: 1px solid #f0f0f0; padding: 0.65rem 0; }
    .item-row:first-child, .item-group-heading + .item-row { border-top: none; padding-top: 0; }
    .item-row.item-inactive .item-head { opacity: 0.55; }
    @keyframes flash { from { background: #fff1c7; } to { background: transparent; } }
    .item-row.flash { animation: flash 1.6s ease-out; }
    .item-head  { display: flex; align-items: center; gap: 0.6rem; }
    .item-info  { flex: 1; min-width: 0; }
    .item-name  { font-weight: 600; font-size: 0.92rem; overflow-wrap: anywhere; }
    .item-price { font-size: 0.8rem; color: #888; margin-top: 0.1rem; }
    .item-badge { font-size: 0.72rem; font-weight: 500; color: #999; margin-left: 0.4rem; }
    .item-badge.oos { color: #c00; }
    .stepper  { display: flex; align-items: center; border: 1.5px solid #e0e0e0; border-radius: 10px; flex-shrink: 0; }
    .step-btn { width: 2.5rem; height: 2.5rem; padding: 0; background: none; color: #111; border-radius: 8px; font-size: 1.2rem; font-weight: 500; }
    .step-btn:disabled { background: none; color: #ccc; }
    .step-val { min-width: 2rem; text-align: center; font-weight: 700; font-size: 0.95rem; font-variant-numeric: tabular-nums; }
    .item-edit { margin-top: 0.75rem; padding: 0.85rem; background: #fafaf7; border-radius: 12px; }
    .mini-label { display: block; font-size: 0.75rem; color: #888; margin-bottom: 0.6rem; }
    .mini-label input, .mini-label select { margin: 0.25rem 0 0; padding: 0.55rem; font-size: 0.9rem; }
    .item-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.25rem; }
    .item-actions .push { margin-left: auto; }
    .add-item-form { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid #f0f0f0; }
    .cat-row { display: flex; gap: 0.4rem; align-items: center; padding: 0.5rem 0; border-top: 1px solid #f0f0f0; }
    .cat-row:first-child { border-top: none; padding-top: 0; }
    .cat-row input { flex: 1 1 auto; min-width: 0; margin-bottom: 0; padding: 0.5rem; font-size: 0.85rem; }
    .cat-move-btn { padding: 0.5rem 0.6rem; }

    /* Device */
    .event-list { list-style: none; display: flex; flex-direction: column; }
    .event-item { display: flex; align-items: flex-start; gap: 0.5rem; padding: 0.4rem 0; border-top: 1px solid #f0f0f0; font-size: 0.83rem; }
    .event-item:first-child { border-top: none; }
    .event-item .event-dot { margin-top: 0.4em; }
    .event-dot  { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    .event-name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .event-meta { display: block; color: #aaa; font-size: 0.75rem; margin-top: 0.1rem; }
    .fridge-status { display: flex; align-items: center; gap: 0.65rem; }
    .setting-rows { margin-top: 1.1rem; border-top: 1px solid #f0f0ea; }
    .setting-row {
      display: flex; align-items: center; gap: 0.75rem; background: none; color: #111;
      border-radius: 0; padding: 0.9rem 0; border-bottom: 1px solid #f0f0ea;
      font-weight: 400; font-size: 0.9rem; text-align: left;
    }
    .setting-row:hover:not(:disabled) { opacity: 0.7; }
    .setting-label { flex-shrink: 0; color: #666; }
    .setting-value { flex: 1; min-width: 0; text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chev { color: #bbb; font-size: 1.2rem; line-height: 1; transition: transform 0.15s; }
    .setting-row[aria-expanded="true"] .chev { transform: rotate(90deg); }
    .setting-panel { padding: 0.9rem 0 1.1rem; border-bottom: 1px solid #f0f0ea; }
    .panel-note { margin: 0 0 0.9rem; }
    .panel-note:empty { display: none; }
    .fw-note { margin: 0 0 0.9rem; }
    .fw-note code { font-size: 0.9em; background: #f4f4ef; padding: 0.05rem 0.3rem; border-radius: 4px; }
    .fw-info { margin: 0.2rem 0 0.9rem; }
    .fw-info .warn { color: #b45309; }
    #fwChooseBtn { margin-bottom: 0.3rem; }
    details.more { margin-top: 1.1rem; border-top: 1px solid #f0f0ea; padding-top: 0.9rem; }
    details.more summary { cursor: pointer; font-size: 0.85rem; font-weight: 600; color: #555; list-style: none; }
    details.more summary::-webkit-details-marker { display: none; }
    details.more summary::after { content: '\\203A'; display: inline-block; margin-left: 0.4rem; color: #bbb; transition: transform 0.15s; }
    details.more[open] summary::after { transform: rotate(90deg); }
    details.more[open] summary { margin-bottom: 0.75rem; }
    .card.danger { border: 1.5px solid #f5c0c0; }
    .card.danger h2 { color: #c00; }
    .danger-item + .danger-item { border-top: 1px solid #f7e0e0; margin-top: 1rem; padding-top: 1rem; }
    .danger-btn { background: #fff; color: #c00; border: 1.5px solid #f5c0c0; }
    .danger-btn:hover:not(:disabled) { opacity: 1; background: #fef0f0; }
    .danger-btn:disabled { background: #fff; color: #e0a0a0; }
  </style>
</head>
<body>

<div id="login">
  <div class="card">
    <div class="emoji">&#x1F512;</div>
    <h1>Fridge Admin</h1>
    <input type="password" id="passInput" placeholder="Admin password" autocomplete="current-password">
    <button id="loginBtn">Sign in</button>
    <p class="msg err" id="loginErr"></p>
  </div>
</div>

<div id="dashboard">
  <header class="topbar">
    <div class="wrap topbar-inner">
      <span class="dot" id="dot"></span>
      <div class="topbar-text">
        <div class="status-main" id="statusText">Checking&#x2026;</div>
        <div class="status-sub"  id="lastSeenText"></div>
      </div>
      <a class="test-pill" id="testPill" href="#device" hidden>TEST</a>
      <a class="test-pill paused-pill" id="pausedPill" href="#device" hidden>PAUSED</a>
      <button class="icon-btn" id="refreshBtn" title="Refresh" aria-label="Refresh">&#x21BB;</button>
    </div>
  </header>

  <main id="scroller">
  <div class="wrap content">

    <section class="tab" data-tab="home" hidden>
      <div class="card">
        <div class="card-head">
          <h2>Sales</h2>
          <a class="link" href="#insights">Insights &#x2192;</a>
        </div>
        <div class="hero">
          <div>
            <div class="hero-num" id="statTodayRev">&#x2014;</div>
            <div class="stat-label">Revenue today</div>
          </div>
          <div class="hero-side">
            <div class="stat-num" id="statTodayCount">&#x2014;</div>
            <div class="stat-label">Sold today</div>
          </div>
        </div>
        <p class="week-readout" id="weekReadout"></p>
        <div class="week" id="weekChart"></div>
        <ul class="by-item" id="todayByItem"></ul>
        <p class="status-sub all-time" id="statAllTime"></p>
      </div>

      <div class="card">
        <h2>Door</h2>
        <div class="btn-row">
          <button id="unlockBtn">&#x1F513; Unlock</button>
          <button id="lockBtn" class="secondary">&#x1F512; Lock</button>
        </div>
        <p class="msg" id="controlMsg"></p>
      </div>

      <div class="card" id="restockCard" hidden>
        <h2>Needs restock</h2>
        <div id="restockList"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>Latest orders</h2>
          <a class="link" href="#orders">See all &#x2192;</a>
        </div>
        <div id="latestOrders"><p class="empty">Loading&#x2026;</p></div>
      </div>
    </section>

    <section class="tab" data-tab="items" hidden>
      <div class="card">
        <h2>Items</h2>
        <div id="itemsList"><p class="empty">Loading&#x2026;</p></div>
        <div class="add-item-form">
          <h3 class="item-group-heading">Add an item</h3>
          <input type="text" id="newItemName" placeholder="Item name">
          <div class="two-col">
            <input type="number" id="newItemPrice" step="0.01" min="0.01" inputmode="decimal" placeholder="Price ($)">
            <input type="number" id="newItemStock" step="1" min="0" inputmode="numeric" placeholder="Initial stock">
          </div>
          <select id="newItemCategory"><option value="">No category</option></select>
          <button id="addItemBtn">Add item</button>
          <p class="msg" id="addItemMsg"></p>
        </div>
      </div>

      <div class="card">
        <h2>Categories</h2>
        <p class="status-sub" style="margin:-0.5rem 0 1rem">Sections on the buy page, shown in this order. Items without a category go last, under &ldquo;Other&rdquo;.</p>
        <div id="categoriesList"><p class="empty">Loading&#x2026;</p></div>
        <div class="add-item-form">
          <input type="text" id="newCategoryName" placeholder="Category name, e.g. Drinks">
          <button id="addCategoryBtn">Add category</button>
          <p class="msg" id="addCategoryMsg"></p>
        </div>
      </div>

      <div class="card">
        <h2>Forgot something?</h2>
        <p class="status-sub" style="margin:-0.5rem 0 1rem">Suggestions shown after a customer taps Pay, up to 3 per section. Items already in the cart or sold out are left out, and so is a category the cart already has something from. Shown only when there&rsquo;s something to suggest. If the customer goes back to the menu and pays again, it comes back only with items they haven&rsquo;t been shown yet. Saved as you tap.</p>
        <div class="chips" id="suggestChips" role="group" aria-label="Sections to suggest"><p class="empty">Loading&#x2026;</p></div>
        <p class="status-sub" id="suggestNote"></p>
        <h3 class="item-group-heading chart-heading">Holdout test</h3>
        <p class="status-sub" style="margin:0 0 0.75rem">Is the step adding sales, or taking credit for things customers would have bought anyway? While this is on, a random 1 in ${Math.round(1 / HOLDOUT_SHARE)} customers who&rsquo;d see the step skip it, and Insights &rarr; Sales compares what the two groups spend. It takes a while: at one fridge&rsquo;s traffic, a big difference (around 20% more spend) shows up in a few months, a modest one (10%) in most of a year, and a small one may never. Check it as often as you like, and turn it off once it has an answer. Off pauses it; on again carries on the same test.</p>
        <div class="chips" id="holdoutChips" role="group" aria-label="Holdout test"></div>
        <p class="msg" id="suggestMsg"></p>
      </div>
    </section>

    <section class="tab" data-tab="orders" hidden>
      <div class="card">
        <h2>Orders</h2>
        <div class="chips" id="orderFilters" role="group" aria-label="Filter orders">
          <button class="chip active" data-status="" aria-pressed="true">All</button>
          <button class="chip" data-status="complete" aria-pressed="false">Completed</button>
          <button class="chip" data-status="pending,paid,dispensing" aria-pressed="false">In progress</button>
          <button class="chip" data-status="refunded,timed_out" aria-pressed="false">Refunded / timed out</button>
        </div>
        <div id="ordersList"><p class="empty">Loading&#x2026;</p></div>
        <button class="secondary" id="loadMoreBtn" hidden>Load more</button>
      </div>
    </section>

    <!-- Three views, picked by the switch: each card names the one it's in
         with data-view, and CSS shows only the current view's cards. -->
    <section class="tab" data-tab="insights" id="insightsTab" data-view="sales" hidden>
      <div class="seg" id="insightsViews" role="group" aria-label="Insights view">
        <button data-show="sales" aria-pressed="true">Sales</button>
        <button data-show="stock" aria-pressed="false">Stock</button>
        <button data-show="weather" aria-pressed="false">Weather</button>
      </div>

      <!-- Sales: everything here follows the range picked here. -->
      <div class="range-bar" data-view="sales">
        <div class="chips" id="rangeChips" role="group" aria-label="Time range">
          <button class="chip" data-range="7" aria-pressed="false">7 days</button>
          <button class="chip" data-range="30" aria-pressed="false">30 days</button>
          <button class="chip" data-range="all" aria-pressed="false">All time</button>
          <button class="chip" data-range="custom" aria-pressed="false">Custom</button>
        </div>
        <div class="two-col" id="rangeCustom" hidden>
          <div>
            <label class="field-label" for="rangeFrom">From</label>
            <input type="date" id="rangeFrom">
          </div>
          <div>
            <label class="field-label" for="rangeTo">To</label>
            <input type="date" id="rangeTo">
          </div>
        </div>
        <p class="range-label" id="rangeLabel"></p>
        <p class="msg" id="rangeMsg"></p>
      </div>

      <div class="card" data-view="sales">
        <h2>Summary</h2>
        <div class="tiles" id="insSummary"></div>
        <div class="ins-notes" id="insNotes"></div>
      </div>

      <div class="card" data-view="sales">
        <h2>Busiest times</h2>
        <h3 class="item-group-heading">Time of day</h3>
        <p class="week-readout" id="hourReadout"></p>
        <div class="week" id="hourChart"></div>
        <h3 class="item-group-heading chart-heading">Day of week</h3>
        <p class="week-readout" id="dowReadout"></p>
        <div class="week" id="dowChart"></div>
      </div>

      <div class="card" data-view="sales">
        <h2>Top items</h2>
        <ol class="top-list" id="topItems"><li class="empty">Loading&#x2026;</li></ol>
        <div id="pairsBox" hidden>
          <h3 class="item-group-heading">Often bought together</h3>
          <ul class="by-item" id="pairs"></ul>
        </div>
      </div>

      <!-- How the buy page's step before payment did over the range. -->
      <div class="card" data-view="sales" id="sgCard" hidden>
        <h2>Forgot something?</h2>
        <div class="tiles" id="sgTiles"></div>
        <div id="sgSectionsBox" hidden>
          <h3 class="item-group-heading chart-heading">By section</h3>
          <div id="sgSections"></div>
        </div>
        <div id="sgItemsBox" hidden>
          <h3 class="item-group-heading chart-heading">Most added</h3>
          <ul class="by-item" id="sgItems"></ul>
        </div>
        <div class="ins-notes" id="sgNotes"></div>
        <!-- The holdout test: the whole test, whatever the range. -->
        <div id="sgTestBox" hidden>
          <h3 class="item-group-heading chart-heading">Holdout test</h3>
          <div id="sgTest"></div>
        </div>
      </div>

      <!-- Stock: fixed windows, each card saying which. -->
      <div class="card" data-view="stock">
        <h2>Restock forecast</h2>
        <p class="hint" id="forecastHint"></p>
        <p class="hint wx-note" id="wxNote"></p>
        <div id="forecast"><p class="empty">Loading&#x2026;</p></div>
      </div>

      <div class="card" data-view="stock">
        <h2>Sell-outs</h2>
        <p class="hint" id="selloutHint"></p>
        <div id="sellouts"><p class="empty">Loading&#x2026;</p></div>
      </div>

      <!-- Weather: every recorded day. -->
      <div class="card" data-view="weather" id="wxSetupCard" hidden>
        <h2>Weather</h2>
        <p class="hint">See how rain and temperature affect sales, with a forecast for the days ahead. It starts once the fridge&rsquo;s location is set.</p>
        <button id="wxSetupBtn">Set the location</button>
      </div>

      <div class="card" data-view="weather" id="wxForecastCard" hidden>
        <h2>Next 5 days</h2>
        <div class="wx-strip" id="wxStrip"></div>
      </div>

      <div class="card" data-view="weather" id="wxRecentCard" hidden>
        <h2>Recent days</h2>
        <ul class="wx-recent" id="wxRecent"></ul>
      </div>

      <div class="card" data-view="weather" id="wxStatsCard" hidden>
        <h2>Weather &amp; sales</h2>
        <p class="hint" id="wxHint"></p>
        <h3 class="item-group-heading">Rain</h3>
        <div id="wxRain"></div>
        <div id="wxTempBox" hidden>
          <h3 class="item-group-heading chart-heading">Daily high</h3>
          <p class="week-readout" id="wxTempReadout"></p>
          <div class="week" id="wxTempChart"></div>
        </div>
        <div id="wxItemsBox" hidden>
          <h3 class="item-group-heading chart-heading">By item</h3>
          <div id="wxItems"></div>
        </div>
        <p class="hint" id="wxSigNote" style="margin:1rem 0 0" hidden>* means p &lt; 0.05.</p>
      </div>
    </section>

    <!-- Device: three views, switched like Insights' (cards carry data-view,
         CSS shows the current view's): Fridge (connection, test mode,
         restarts), Store (hours, weather location) and Activity. -->
    <section class="tab" data-tab="device" id="deviceTab" data-view="fridge" hidden>
      <div class="seg" id="deviceViews" role="group" aria-label="Device view">
        <button data-show="fridge" aria-pressed="true">Fridge</button>
        <button data-show="store" aria-pressed="false">Store</button>
        <button data-show="activity" aria-pressed="false">Activity</button>
      </div>

      <!-- WiFi, firmware and broker are rows showing what's in use; tapping
           one opens its form beneath it, one at a time. -->
      <div class="card" data-view="fridge">
        <h2>Fridge</h2>
        <div class="fridge-status">
          <span class="dot" id="infoDot"></span>
          <div>
            <p class="status-main" id="infoStatus">&#x2014;</p>
            <p class="status-sub" id="infoLastSeen"></p>
          </div>
        </div>
        <div class="setting-rows">
          <button class="setting-row" aria-expanded="false" aria-controls="wifiPanel">
            <span class="setting-label">WiFi</span>
            <span class="setting-value" id="infoNetwork">&#x2014;</span>
            <span class="chev" aria-hidden="true">&#x203A;</span>
          </button>
          <div class="setting-panel" id="wifiPanel" hidden>
            <p class="status-sub panel-note" id="infoSignal"></p>
            <label class="field-label" for="wifiSsid">Change network</label>
            <input type="text"     id="wifiSsid" placeholder="Network name (SSID)" autocomplete="off">
            <input type="password" id="wifiPass" placeholder="Password" autocomplete="new-password">
            <button id="wifiBtn">Update WiFi</button>
            <p class="msg" id="wifiMsg"></p>
          </div>

          <button class="setting-row" aria-expanded="false" aria-controls="otaPanel">
            <span class="setting-label">Firmware</span>
            <span class="setting-value" id="infoFirmware">&#x2014;</span>
            <span class="chev" aria-hidden="true">&#x203A;</span>
          </button>
          <div class="setting-panel" id="otaPanel" hidden>
            <p class="status-sub fw-note">Upload <code>firmware.bin</code> from <code>.pio/build/esp32dev/</code>.</p>
            <input type="file" id="fwFile" accept=".bin,application/octet-stream" hidden>
            <button class="secondary" id="fwChooseBtn">Choose firmware file</button>
            <p class="msg" id="fwMsg"></p>
            <dl class="kv fw-info" id="fwInfo" hidden>
              <dt>File</dt> <dd id="fwVersion"></dd>
              <dt>Link</dt>     <dd id="fwLink"></dd>
            </dl>
            <button id="otaBtn">Push Update</button>
            <p class="msg" id="otaMsg"></p>
            <details class="more">
              <summary>Use a link instead</summary>
              <label class="field-label" for="otaUrl" style="margin-top:0.75rem">Firmware file&rsquo;s URL</label>
              <input type="url" id="otaUrl" placeholder="https://.../firmware.bin">
            </details>
          </div>

          <button class="setting-row" aria-expanded="false" aria-controls="brokerPanel">
            <span class="setting-label">MQTT broker</span>
            <span class="setting-value" id="infoBroker">&#x2014;</span>
            <span class="chev" aria-hidden="true">&#x203A;</span>
          </button>
          <div class="setting-panel" id="brokerPanel" hidden>
            <dl class="kv">
              <dt>In use</dt> <dd id="brokerInUse">&#x2014;</dd>
            </dl>
            <p class="msg" id="brokerMove"></p>
            <details class="more" id="brokerMore">
            <summary>Move to another broker</summary>
            <p class="hint" style="margin-top:0.75rem">If the move fails, the fridge comes back to this broker by itself.</p>
            <label class="field-label" for="brokerHost">New broker</label>
          <input type="text" id="brokerHost" placeholder="Host, e.g. xxxx.emqxsl.com" autocomplete="off" autocapitalize="none" spellcheck="false">
          <input type="number" id="brokerPort" placeholder="Port" value="8883" min="1" max="65535" inputmode="numeric">
          <label class="field-label" for="brokerServerUser">Server&rsquo;s login</label>
          <input type="text" id="brokerServerUser" placeholder="Username" autocomplete="off" autocapitalize="none" spellcheck="false">
          <input type="password" id="brokerServerPass" placeholder="Password" autocomplete="new-password">
          <label class="field-label" for="brokerFridgeUser">Fridge&rsquo;s login</label>
          <input type="text" id="brokerFridgeUser" placeholder="Username" autocomplete="off" autocapitalize="none" spellcheck="false">
          <input type="password" id="brokerFridgePass" placeholder="Password" autocomplete="new-password">
          <button id="brokerBtn">Test logins &amp; move</button>
          <p class="msg" id="brokerMsg"></p>
            </details>
          </div>
        </div>
      </div>

      <div class="card" id="pauseCard" data-view="fridge">
        <div class="card-head">
          <h2>Pause sales</h2>
          <span class="test-state" id="pauseState">Off</span>
        </div>
        <p class="status-sub" style="margin:0 0 0.75rem">Stops new orders and shows customers a &ldquo;back shortly&rdquo; page, for restocking, cleaning or a problem with the fridge. Orders already being paid still go through, and Unlock on Home still works.</p>
        <input type="text" id="pauseNote" maxlength="120" autocomplete="off" placeholder="Note for customers (optional), e.g. Restocking, back at 3" aria-label="Note for customers">
        <button id="pauseBtn">Pause sales</button>
        <button class="secondary" id="pauseNoteBtn" style="margin-top:0.6rem" hidden>Update note</button>
        <p class="msg" id="pauseMsg"></p>
      </div>

      <div class="card" id="testCard" data-view="fridge">
        <div class="card-head">
          <h2>Test mode</h2>
          <span class="test-state" id="testState">Off</span>
        </div>
        <p class="status-sub" style="margin:0 0 0.75rem">Pay with test card 4111 1111 1111 1111. Nothing is charged, but the fridge still unlocks, so anyone who scans could use it. Turns itself off after <span id="testMinutes">30</span> minutes.</p>
        <button id="testBtn">Turn on</button>
        <p class="msg" id="testMsg"></p>
        <details class="more" id="testMore">
          <summary>Setup &amp; test orders</summary>
          <p class="hint" id="testSetup" hidden>Not set up: add the SQUARE_SANDBOX_* variables in Railway.</p>
          <p class="status-sub" style="margin:0.75rem 0 0.4rem">Sandbox webhook URL (payment.updated):</p>
          <p class="mono" id="testWebhookUrl">&#x2014;</p>
          <button class="secondary" id="clearTestOrdersBtn" style="margin-top:1rem">Delete test orders</button>
          <p class="msg" id="clearTestOrdersMsg"></p>
        </details>
      </div>

      <div class="card danger" data-view="fridge">
        <h2>Danger zone</h2>
        <div class="danger-item">
          <button class="danger-btn" id="rebootBtn">&#x1F504; Reboot device</button>
          <p class="msg" id="rebootMsg"></p>
        </div>
        <div class="danger-item">
          <p class="hint">Erases the saved WiFi and reboots into the &ldquo;FridgeSetup&rdquo; hotspot. The fridge stays offline until it&rsquo;s set up again.</p>
          <button class="danger-btn" id="wifiResetBtn">&#x26A0;&#xFE0F; Reset WiFi &amp; enter setup mode</button>
          <p class="msg" id="wifiResetMsg"></p>
        </div>
      </div>

      <div class="card" id="storeCard" data-view="store">
        <h2>Hours</h2>
        <h3 class="item-group-heading">Time zone</h3>
        <label class="field-label" for="tzSelect">When &ldquo;Today&rdquo; starts for sales stats</label>
        <select id="tzSelect"></select>
        <p class="status-sub" id="tzNow" style="margin:-0.35rem 0 0.75rem"></p>
        <button class="secondary" id="settingsBtn">Save time zone</button>
        <p class="msg" id="settingsMsg"></p>

        <h3 class="item-group-heading chart-heading">Open days</h3>
        <p class="status-sub" style="margin:0 0 0.75rem">Days the fridge is in use. Closed days don&rsquo;t count toward daily averages, the restock forecast or the weather comparisons, and closed weekdays are left off the day-of-week chart. A sale made on a closed day still counts in the totals. Saved as you tap.</p>
        <div class="chips" id="openDayChips" role="group" aria-label="Open days"></div>
        <p class="msg" id="openDaysMsg"></p>

        <h3 class="item-group-heading chart-heading">Closed dates</h3>
        <p class="status-sub" style="margin:0 0 0.75rem">Vacations, holidays and other one-off closures, counted the same way as closed weekdays. Keep past ones listed: they stop those days from dragging down the averages.</p>
        <div class="closed-list" id="closedDatesList"></div>
        <div class="two-col closed-range">
          <div>
            <label class="field-label" for="closedFrom">First closed day</label>
            <input type="date" id="closedFrom">
          </div>
          <div>
            <label class="field-label" for="closedTo">Last (if more than one)</label>
            <input type="date" id="closedTo">
          </div>
        </div>
        <button class="secondary" id="closedAddBtn">Add closed dates</button>
        <p class="msg" id="closedDatesMsg"></p>
      </div>

      <div class="card" data-view="store">
        <h2>Weather location</h2>
        <p class="status-sub" style="margin:0 0 0.75rem">Where the fridge is, for weather from the National Weather Service (US only). Each finished day&rsquo;s weather is recorded from the nearest airport station.</p>
        <p class="wx-place" id="wxPlace">Not set</p>
        <div class="wx-zip">
          <input type="text" id="wxZip" inputmode="numeric" autocomplete="postal-code" placeholder="ZIP code, e.g. 98101" aria-label="ZIP code">
          <button class="sm-btn primary" id="wxSaveBtn">Save</button>
        </div>
        <button class="secondary" id="wxHereBtn">&#x1F4CD; Or use this phone&rsquo;s location</button>
        <p class="msg" id="wxMsg"></p>
      </div>

      <div class="card danger" data-view="store">
        <h2>Danger zone</h2>
        <div class="danger-item">
          <p class="hint">Deletes every order, including the history the sales stats are based on.</p>
          <button class="danger-btn" id="clearOrdersBtn">Clear all orders</button>
          <p class="msg" id="clearOrdersMsg"></p>
        </div>
      </div>

      <div class="card" data-view="activity">
        <h2>Activity</h2>
        <div id="eventLog"><p class="empty">No events yet.</p></div>
      </div>

      <button class="secondary" id="logoutBtn">Sign out</button>
    </section>

  </div>
  </main>

  <nav class="tabbar" aria-label="Sections">
    <div class="wrap tabbar-inner">
      <button class="tab-btn" data-tab="home">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/></svg>
        Home
      </button>
      <button class="tab-btn" data-tab="items">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5"/><path d="M12 13v8"/></svg>
        Items
        <span class="tab-dot" id="itemsTabDot" title="Something is out of stock" hidden></span>
      </button>
      <button class="tab-btn" data-tab="orders">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/></svg>
        Orders
      </button>
      <button class="tab-btn" data-tab="insights">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21h18"/><path d="M6 17v-5"/><path d="M11 17V7"/><path d="M16 17v-8"/><path d="M21 17V4"/></svg>
        Insights
      </button>
      <button class="tab-btn" data-tab="device">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/></svg>
        Device
      </button>
    </div>
  </nav>
</div>

<script>
  var token    = localStorage.getItem('adminToken');
  var DEVICEID = '${DEVICE_ID()}';

  var TABS       = ['home', 'items', 'orders', 'insights', 'device'];
  var LOW_STOCK  = 3;   // Home's "Needs restock" lists active items at or below this
  var ORDER_PAGE = 20;

  function api(method, path, body) {
    return fetch(path, {
      method: method,
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function(r) {
      if (r.status === 401) { doLogout(); throw new Error('Wrong password.'); }
      return r.json().then(function(data) {
        if (!r.ok) {
          var err = new Error(data.error || 'Request failed');
          err.status = r.status;
          err.data   = data;
          throw err;
        }
        return data;
      });
    });
  }

  var loginEl     = document.getElementById('login');
  var dashboardEl = document.getElementById('dashboard');
  var passInput   = document.getElementById('passInput');
  var loginBtn    = document.getElementById('loginBtn');
  var loginErr    = document.getElementById('loginErr');

  loginBtn.addEventListener('click', tryLogin);
  passInput.addEventListener('keydown', function(e) { if (e.key === 'Enter') tryLogin(); });

  function tryLogin() {
    loginErr.textContent = '';
    loginBtn.disabled = true;
    loginBtn.textContent = 'Signing in...';
    token = passInput.value;
    api('GET', '/admin/status').then(function() {
      localStorage.setItem('adminToken', token);
      showDashboard();
    }).catch(function(e) {
      loginErr.textContent = e.message;
      token = null;
    }).finally(function() {
      loginBtn.disabled = false;
      loginBtn.textContent = 'Sign in';
    });
  }

  function doLogout() {
    stopPolling();
    dashboardOn = false;
    localStorage.removeItem('adminToken');
    token = null;
    loginEl.style.display = 'flex';
    dashboardEl.style.display = 'none';
    passInput.value = '';
  }
  document.getElementById('logoutBtn').addEventListener('click', doLogout);

  // ── Tabs & polling ──────────────────────────────────────────────────────────
  // Only the visible tab polls, and nothing polls while the app is in the
  // background. The header's status line shows on every tab, so it always does.

  var TAB_REFRESH = {
    home:     { every: 30000, run: function() { refreshStats(); refreshItems(); refreshLatestOrders(); } },
    items:    { every: 30000, run: function() { refreshCategories(); refreshItems(); refreshSuggest(); } },
    orders:   { every: 30000, run: function() { refreshOrders(); } },
    insights: { every: 60000, run: function() { refreshInsights(); } },
    device:   { every: 10000, run: function() { refreshEvents(); showStoreTime(); refreshBroker(); } },
  };

  var dashboardOn = false;
  var activeTab   = null;
  var statusTimer = null;
  var tabTimer    = null;
  var tabSections = document.querySelectorAll('.tab');
  var tabButtons  = document.querySelectorAll('.tab-btn');
  var scroller    = document.getElementById('scroller');   // the only part of the page that scrolls

  function startPolling() {
    stopPolling();
    statusTimer = setInterval(refreshStatus, 15000);
    tabTimer    = setInterval(TAB_REFRESH[activeTab].run, TAB_REFRESH[activeTab].every);
  }

  function stopPolling() {
    clearInterval(statusTimer);
    clearInterval(tabTimer);
    statusTimer = tabTimer = null;
  }

  function showTab(name) {
    if (TABS.indexOf(name) === -1) name = 'home';
    activeTab = name;
    tabSections.forEach(function(s) { s.hidden = s.getAttribute('data-tab') !== name; });
    tabButtons.forEach(function(b) {
      var on = b.getAttribute('data-tab') === name;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    try { localStorage.setItem('adminTab', name); } catch (e) {}
    scroller.scrollTop = 0;
    TAB_REFRESH[name].run();
    if (!document.hidden) startPolling();
  }

  tabButtons.forEach(function(b) {
    b.addEventListener('click', function() {
      var name = b.getAttribute('data-tab');
      if (name === activeTab) { scroller.scrollTo({ top: 0, behavior: 'smooth' }); return; }
      location.hash = name;
    });
  });

  // The hash drives the tab, so the back button steps back through tabs.
  window.addEventListener('hashchange', function() {
    if (dashboardOn) showTab(location.hash.slice(1));
  });

  document.addEventListener('visibilitychange', function() {
    if (!dashboardOn) return;
    if (document.hidden) { stopPolling(); return; }
    refreshStatus();
    TAB_REFRESH[activeTab].run();
    startPolling();
  });

  document.getElementById('refreshBtn').addEventListener('click', function() {
    var icon = this;
    icon.classList.remove('spinning');
    void icon.offsetWidth; // force reflow to restart animation
    icon.classList.add('spinning');
    icon.addEventListener('animationend', function() { icon.classList.remove('spinning'); }, { once: true });
    refreshStatus();
    TAB_REFRESH[activeTab].run();
  });

  function showDashboard() {
    loginEl.style.display = 'none';
    dashboardEl.style.display = 'flex';
    dashboardOn = true;
    refreshStatus();
    loadSettings();
    refreshCategories();
    // A home-screen PWA always opens at /admin with no hash, so fall back to
    // the last tab used.
    var saved = null;
    try { saved = localStorage.getItem('adminTab'); } catch (e) {}
    var tab = location.hash.slice(1);
    if (TABS.indexOf(tab) === -1) tab = TABS.indexOf(saved) !== -1 ? saved : 'home';
    history.replaceState(null, '', '#' + tab);
    showTab(tab);
  }

  // ── Views within a tab ──────────────────────────────────────────────────────
  // A tab's .seg buttons (data-show) pick which of its cards (data-view)
  // show; CSS does the hiding. The choice is remembered. Returns a function
  // that switches view from code, for links into a view.
  function viewSwitch(tabId, segId, storageKey) {
    var tab   = document.getElementById(tabId);
    var seg   = document.getElementById(segId);
    var views = Array.prototype.map.call(seg.querySelectorAll('button'), function(b) { return b.getAttribute('data-show'); });
    var current = views[0];
    try { current = localStorage.getItem(storageKey) || current; } catch (e) {}
    if (views.indexOf(current) === -1) current = views[0];

    function show(view) {
      current = view;
      tab.setAttribute('data-view', view);
      seg.querySelectorAll('button').forEach(function(b) {
        b.setAttribute('aria-pressed', b.getAttribute('data-show') === view ? 'true' : 'false');
      });
      try { localStorage.setItem(storageKey, view); } catch (e) {}
    }
    show(current);

    seg.addEventListener('click', function(e) {
      var b = e.target.closest('button');
      if (!b || b.getAttribute('data-show') === current) return;
      show(b.getAttribute('data-show'));
      scroller.scrollTop = 0;
    });
    return show;
  }

  var showDeviceView = viewSwitch('deviceTab', 'deviceViews', 'deviceView');

  // The Fridge card's rows: tapping one opens its form and closes any other.
  var settingRows = document.querySelectorAll('.setting-row');
  settingRows.forEach(function(row) {
    row.addEventListener('click', function() {
      var open = row.getAttribute('aria-expanded') !== 'true';
      settingRows.forEach(function(r) {
        var on = r === row && open;
        r.setAttribute('aria-expanded', on ? 'true' : 'false');
        document.getElementById(r.getAttribute('aria-controls')).hidden = !on;
      });
    });
  });

  // The header's PAUSED pill leads to the Pause sales card.
  document.getElementById('pausedPill').addEventListener('click', function() {
    showDeviceView('fridge');
    setTimeout(function() { document.getElementById('pauseCard').scrollIntoView({ block: 'start' }); }, 50);
  });

  // The header's TEST pill leads to the Test mode card.
  document.getElementById('testPill').addEventListener('click', function() {
    showDeviceView('fridge');
    setTimeout(function() { document.getElementById('testCard').scrollIntoView({ block: 'start' }); }, 50);
  });

  // ── Status ──────────────────────────────────────────────────────────────────

  var lastStatus = null;   // the latest /admin/status response

  function refreshStatus() {
    api('GET', '/admin/status').then(function(d) {
      lastStatus = d;
      renderTest(d.test);
      renderPause(d.pause);
      document.getElementById('dot').className          = 'dot ' + (d.online ? 'online' : 'offline');
      document.getElementById('statusText').textContent   = (d.online ? 'Online' : 'Offline') + ' — ' + DEVICEID;
      document.getElementById('lastSeenText').textContent = d.lastSeen ? 'Last seen ' + timeAgo(d.lastSeen) : '';
      document.getElementById('infoDot').className        = 'dot ' + (d.online ? 'online' : 'offline');
      document.getElementById('infoStatus').textContent   = d.online ? 'Online' : 'Offline';
      document.getElementById('infoLastSeen').textContent = d.lastSeen ? 'Last seen ' + timeAgo(d.lastSeen) : 'Not seen since the server started';
      // The fridge reports its network and firmware only when it starts up,
      // so after a server restart they're unknown until its next restart.
      var w = d.wifi || {};
      var qual = w.ssid ? (w.rssi >= -55 ? 'Excellent' : w.rssi >= -65 ? 'Good' : w.rssi >= -75 ? 'Fair' : 'Weak') : '';
      document.getElementById('infoNetwork').textContent  = w.ssid ? w.ssid + ' \u00B7 ' + qual.toLowerCase() + ' signal' : 'Not reported yet';
      document.getElementById('infoSignal').textContent   = w.ssid
        ? 'Connected to ' + w.ssid + ', signal ' + qual.toLowerCase() + ' (' + w.rssi + ' dBm).'
        : 'The fridge reports its network and firmware when it starts up, so they show after its next restart.';
      document.getElementById('infoFirmware').textContent = w.version ? 'v' + w.version : 'Not reported yet';
      fridgeVersion = w.version || null;
    }).catch(function() {});
  }

  // ── Test mode ───────────────────────────────────────────────────────────────

  var testBtn = document.getElementById('testBtn');
  var testMsg = document.getElementById('testMsg');

  function testMinutesLeft(t) {
    return Math.max(1, Math.ceil((new Date(t.until).getTime() - Date.now()) / 60000));
  }

  function renderTest(t) {
    if (!t) return;   // a server from before test mode (only while a deploy rolls out)
    var pill  = document.getElementById('testPill');
    var state = document.getElementById('testState');
    pill.hidden = !t.on;
    if (t.on) pill.textContent = 'TEST \u00B7 ' + testMinutesLeft(t) + ' min';
    state.textContent = t.on ? 'On \u00B7 ' + testMinutesLeft(t) + ' min left' : 'Off';
    state.className   = 'test-state' + (t.on ? ' on' : '');
    testBtn.textContent = t.on ? 'Turn off' : 'Turn on for ' + t.minutes + ' minutes';
    testBtn.disabled    = !t.on && !t.sandbox_configured;
    document.getElementById('testMinutes').textContent    = t.minutes;
    document.getElementById('testSetup').hidden           = t.sandbox_configured;
    document.getElementById('testWebhookUrl').textContent = t.webhook_url || 'Set BASE_URL in Railway first';
    // Setup details start open until the sandbox is set up.
    if (!testMoreSet) { document.getElementById('testMore').open = !t.sandbox_configured; testMoreSet = true; }
  }
  var testMoreSet = false;

  testBtn.addEventListener('click', function() {
    var on = !(lastStatus && lastStatus.test.on);
    if (on && !confirm('Turn on test mode? Until it switches off, the fridge unlocks for test-card payments.')) return;
    testBtn.disabled = true;
    flashMsg(testMsg, 'msg', '', 0);
    api('POST', '/admin/test-mode', { on: on }).then(function() {
      flashMsg(testMsg, 'msg', '', 0);
    }).catch(function(e) {
      flashMsg(testMsg, 'msg err', e.message, 6000);
    }).finally(function() {
      refreshStatus();
    });
  });

  document.getElementById('clearTestOrdersBtn').addEventListener('click', function() {
    if (!confirm('Delete every test order? Real orders are kept.')) return;
    var btn = this;
    var msg = document.getElementById('clearTestOrdersMsg');
    btn.disabled = true;
    api('DELETE', '/admin/orders?sandbox=true').then(function(d) {
      orderList    = orderList.filter(function(o) { return !o.sandbox; });
      latestOrders = latestOrders.filter(function(o) { return !o.sandbox; });
      renderOrders();
      renderLatestOrders();
      flashMsg(msg, 'msg ok', 'Deleted ' + d.count + (d.count === 1 ? ' test order.' : ' test orders.'), 4000);
    }).catch(function(err) {
      flashMsg(msg, 'msg err', err.message, 5000);
    }).finally(function() {
      btn.disabled = false;
    });
  });

  // ── Pause sales ─────────────────────────────────────────────────────────────

  var pauseBtn     = document.getElementById('pauseBtn');
  var pauseNoteBtn = document.getElementById('pauseNoteBtn');
  var pauseNote    = document.getElementById('pauseNote');
  var pauseMsg     = document.getElementById('pauseMsg');

  function renderPause(p) {
    if (!p) return;   // a server from before pausing (only while a deploy rolls out)
    document.getElementById('pausedPill').hidden = !p.on;
    var state = document.getElementById('pauseState');
    state.textContent = p.on ? 'Paused ' + timeAgo(p.since) : 'Off';
    state.className   = 'test-state' + (p.on ? ' paused' : '');
    pauseBtn.textContent = p.on ? 'Resume sales' : 'Pause sales';
    pauseNoteBtn.hidden  = !p.on;
    // Show the saved note, unless it's being edited.
    if (p.on && document.activeElement !== pauseNote) pauseNote.value = p.note || '';
  }

  function sendPause(on, done) {
    pauseBtn.disabled = pauseNoteBtn.disabled = true;
    api('POST', '/admin/pause', { on: on, note: pauseNote.value }).then(function() {
      flashMsg(pauseMsg, 'msg ok', done, 4000);
      if (!on) pauseNote.value = '';
    }).catch(function(e) {
      flashMsg(pauseMsg, 'msg err', e.message, 6000);
    }).finally(function() {
      pauseBtn.disabled = pauseNoteBtn.disabled = false;
      refreshStatus();
    });
  }

  pauseBtn.addEventListener('click', function() {
    var on = !(lastStatus && lastStatus.pause && lastStatus.pause.on);
    sendPause(on, on ? 'Sales paused. Customers see a \u201Cback shortly\u201D page.' : 'Sales resumed.');
  });
  pauseNoteBtn.addEventListener('click', function() { sendPause(true, 'Note updated.'); });

  // ── Charts ──────────────────────────────────────────────────────────────────

  // Small single-series column chart; the tallest bar fills the plot.
  // bars: [{ value, label, strong, readout }]. Tapping, hovering or focusing
  // a bar puts its readout in the line above the chart; otherwise that line
  // shows the chart's summary.
  function barChart(el, readoutEl) {
    var chart = { bars: [], summary: '', sel: null };

    function showReadout() {
      readoutEl.textContent = chart.sel === null ? chart.summary : chart.bars[chart.sel].readout;
    }

    chart.render = function(bars, summary) {
      chart.bars    = bars;
      chart.summary = summary;
      if (chart.sel !== null && chart.sel >= bars.length) chart.sel = null;
      var max = bars.reduce(function(m, b) { return Math.max(m, b.value); }, 0);
      el.style.gridTemplateColumns = 'repeat(' + Math.max(bars.length, 1) + ', 1fr)';
      el.innerHTML = bars.map(function(b, i) {
        var height = b.value ? 'max(3px,' + (b.value / max * 100).toFixed(1) + '%)' : '0';
        return '<button class="wk-col' + (b.strong ? ' hl' : '') + (i === chart.sel ? ' sel' : '') + '" data-i="' + i + '"' +
          ' aria-label="' + escapeAttr(b.readout) + '">' +
          '<span class="wk-plot"><span class="wk-bar" style="height:' + height + '"></span></span>' +
          '<span class="wk-label">' + (b.label || '&nbsp;') + '</span>' +
        '</button>';
      }).join('');
      showReadout();
    };

    chart.select = function(i) {
      if (i === chart.sel) return;
      chart.sel = i;
      el.querySelectorAll('.wk-col').forEach(function(c, j) { c.classList.toggle('sel', j === i); });
      showReadout();
    };

    function barIndex(e) {
      var col = e.target.closest('.wk-col');
      return col ? parseInt(col.getAttribute('data-i'), 10) : null;
    }

    el.addEventListener('pointerover', function(e) {
      if (e.pointerType === 'mouse' && barIndex(e) !== null) chart.select(barIndex(e));
    });
    el.addEventListener('pointerleave', function(e) { if (e.pointerType === 'mouse') chart.select(null); });
    el.addEventListener('click', function(e) { if (barIndex(e) !== null) chart.select(barIndex(e)); });
    el.addEventListener('focusin', function(e) { if (barIndex(e) !== null) chart.select(barIndex(e)); });
    el.addEventListener('focusout', function(e) { if (!el.contains(e.relatedTarget)) chart.select(null); });

    return chart;
  }

  // ── Sales ───────────────────────────────────────────────────────────────────

  var weekChart = barChart(document.getElementById('weekChart'), document.getElementById('weekReadout'));

  function refreshStats() {
    api('GET', '/admin/stats').then(function(s) {
      document.getElementById('statTodayRev').textContent   = money(s.todayRevenueCents);
      document.getElementById('statTodayCount').textContent = s.todayCount;
      document.getElementById('statAllTime').textContent    = 'All time: ' + money(s.totalRevenueCents) + ' · ' + s.totalCount + ' sold';
      renderWeek(s.last7Days || []);
      renderTodayByItem(s.todayByItem || []);
    }).catch(function() {});
  }

  // Noon, so the local weekday can never shift a day either way.
  function dayDate(day) { return new Date(day + 'T12:00:00'); }

  function renderWeek(days) {
    var last = days.length - 1;
    var rev = 0, sold = 0;
    days.forEach(function(d) { rev += d.revenue_cents; sold += d.count; });
    weekChart.render(days.map(function(d, i) {
      var name = i === last ? 'Today' : dayDate(d.day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      return {
        value:   d.revenue_cents,
        strong:  i === last,
        label:   i === last ? 'Today' : dayDate(d.day).toLocaleDateString('en-US', { weekday: 'short' }),
        readout: name + ': ' + money(d.revenue_cents) + ' · ' + d.count + ' sold',
      };
    }), days.length ? 'Last 7 days: ' + money(rev) + ' · ' + sold + ' sold' : '');
  }

  function renderTodayByItem(rows) {
    document.getElementById('todayByItem').innerHTML = rows.length
      ? rows.map(function(r) {
          return '<li><span>' + r.quantity + '&times; ' + escapeAttr(r.item_name) + '</span><span class="num">' + money(r.revenue_cents) + '</span></li>';
        }).join('')
      : '<li class="empty">No sales yet today.</li>';
  }

  // ── Insights ────────────────────────────────────────────────────────────────

  var RANGES       = ['7', '30', 'all', 'custom'];
  var SIGNIFICANT  = ${SIGNIFICANT};   // a p-value under this gets a * (see stats.js)
  var DOW_SHORT    = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var DOW_PLURAL   = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
  var hourChart    = barChart(document.getElementById('hourChart'), document.getElementById('hourReadout'));
  var dowChart     = barChart(document.getElementById('dowChart'), document.getElementById('dowReadout'));
  var insightsReq  = 0;
  var rangeFrom    = document.getElementById('rangeFrom');
  var rangeTo      = document.getElementById('rangeTo');
  var rangeMsg     = document.getElementById('rangeMsg');
  // '7', '30', 'all' or 'custom', which uses custom's dates ('YYYY-MM-DD';
  // to '' runs to today). Remembered between visits.
  var insightsRange = '30';
  var custom       = { from: '', to: '' };
  var shownRange   = null;   // the range on screen, from the last load
  try {
    insightsRange = localStorage.getItem('insightsRange') || '30';
    custom = { from: localStorage.getItem('insightsFrom') || '', to: localStorage.getItem('insightsTo') || '' };
  } catch (e) {}
  if (RANGES.indexOf(insightsRange) === -1 || (insightsRange === 'custom' && !custom.from)) insightsRange = '30';

  function saveRange() {
    try {
      localStorage.setItem('insightsRange', insightsRange);
      localStorage.setItem('insightsFrom', custom.from);
      localStorage.setItem('insightsTo', custom.to);
    } catch (err) {}
  }

  function markRange() {
    document.querySelectorAll('#rangeChips .chip').forEach(function(c) {
      var on = c.getAttribute('data-range') === insightsRange;
      c.classList.toggle('active', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    document.getElementById('rangeCustom').hidden = insightsRange !== 'custom';
    rangeFrom.value = custom.from;
    rangeTo.value   = custom.to;
    limitRangeInputs();
  }

  // Neither date can be after today, and to can't be before from.
  function limitRangeInputs() {
    var today = storeToday();
    rangeFrom.max = rangeTo.value && rangeTo.value < today ? rangeTo.value : today;
    rangeTo.min   = rangeFrom.value;
    rangeTo.max   = today;
  }
  markRange();

  document.getElementById('rangeChips').addEventListener('click', function(e) {
    var chip = e.target.closest('.chip');
    if (!chip) return;
    insightsRange = chip.getAttribute('data-range');
    // Custom starts from the range on screen the first time.
    if (insightsRange === 'custom' && !custom.from && shownRange && shownRange.from) {
      custom = { from: shownRange.from, to: shownRange.to };
    }
    saveRange();
    markRange();
    refreshInsights();
  });

  function customChanged() {
    limitRangeInputs();
    if (!rangeFrom.value) return;   // still picking
    if (rangeTo.value && rangeTo.value < rangeFrom.value) {
      flashMsg(rangeMsg, 'msg err', 'The range can’t end before it starts.', 5000);
      return;
    }
    if (rangeFrom.value === custom.from && rangeTo.value === custom.to) return;
    custom = { from: rangeFrom.value, to: rangeTo.value };
    saveRange();
    refreshInsights();
  }
  rangeFrom.addEventListener('change', customChanged);
  rangeTo.addEventListener('change', customChanged);

  // Sales / Stock / Weather. One request fills all three, so switching is
  // instant. Remembered, like the range.
  viewSwitch('insightsTab', 'insightsViews', 'insightsView');

  function refreshInsights() {
    var req   = ++insightsReq;
    var query = insightsRange !== 'custom' ? 'range=' + insightsRange
      : 'from=' + encodeURIComponent(custom.from) + (custom.to ? '&to=' + encodeURIComponent(custom.to) : '');
    api('GET', '/admin/insights?' + query).then(function(ins) {
      if (req !== insightsReq) return;
      shownRange = ins.range;
      if (rangeMsg.className.indexOf('err') !== -1) flashMsg(rangeMsg, 'msg', '');
      // Closed weekdays and dates. any: whether there are closures at all, so
      // the wording says "open days".
      var closed = { days: ins.range.closed_days, dates: ins.range.closed_dates };
      closed.any = closed.days.length > 0 || closed.dates.length > 0;
      renderRangeLabel(ins.range);
      renderSummary(ins.summary, ins.previous, ins.range, closed);
      renderHours(ins.byHour, ins.range.days_counted);
      renderWeekdays(ins.byWeekday, closed);
      renderTopItems(ins.topItems, ins.summary.items, ins.pairs);
      renderSuggestStats(ins.suggestions, ins.summary.revenue_cents, ins.range);
      renderSellouts(ins.sellouts, closed);
      renderWeather(ins.weather, closed);
      renderForecast(ins.forecast);
      renderWeatherStrip(ins.weather, closed);
    }).catch(function(err) {
      // A custom range the server won't take (e.g. over 5 years) says why.
      if (req === insightsReq && err.status === 400) flashMsg(rangeMsg, 'msg err', err.message);
    });
  }

  // Which days the Sales view covers: "Dec 23 – 29, 2026 · 7 days".
  function renderRangeLabel(range) {
    var el = document.getElementById('rangeLabel');
    if (!range.from) { el.textContent = 'All time · no sales yet'; return; }
    var text = closureLabel(range) + ' · ' + (range.all_time ? 'all time' : plural(range.days, 'day'));
    if (!range.all_time && range.first_sale && range.from < range.first_sale) {
      text += ' · first sale ' + dayDate(range.first_sale).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    el.textContent = text;
  }

  // A * for a p-value under SIGNIFICANT: a difference unlikely to be chance.
  // wxStars: whether the weather card has given out any, for its footnote.
  var wxStars = false;
  function isSig(p) { return p !== null && p !== undefined && p < SIGNIFICANT; }
  function sigMark(p) {
    if (!isSig(p)) return '';
    wxStars = true;
    return '*';
  }

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  function hour12(h)   { h = h % 24; return (h % 12 || 12) + (h < 12 ? ' AM' : ' PM'); }
  function hourSpan(h) { return hour12(h) + '–' + hour12(h + 1); }
  function hourTick(h) { return (h % 12 || 12) + (h < 12 ? 'a' : 'p'); }

  // p: the same totals for the stretch just before the range, or null.
  // Revenue, orders and items compare per open day, so a range that happens
  // to hold an extra closed day isn't marked down for it. The per-order
  // figures compare as they are. A * marks a change unlikely to be chance
  // (p.p, from the server).
  function renderSummary(s, p, range, closed) {
    var days = range.days_counted;   // open days in the range, from the first sale
    var anySig = false;
    function perDay(v, d) { return d ? v / d : 0; }
    function delta(cur, prev, pValue) {
      if (!prev) return '';
      var pct = Math.round((cur / prev - 1) * 100);
      var sig = pct !== 0 && isSig(pValue);
      if (sig) anySig = true;
      return '<div class="tile-delta' + (pct > 0 ? ' up' : pct < 0 ? ' down' : '') + '">' +
        (pct > 0 ? '▲ ' : pct < 0 ? '▼ ' : '') + Math.abs(pct) + '%' + (sig ? '<span class="sig">*</span>' : '') + '</div>';
    }
    function tile(value, label, change) {
      return '<div class="tile"><div class="tile-num">' + value + '</div><div class="stat-label">' + label + '</div>' + (change || '') + '</div>';
    }
    document.getElementById('insSummary').innerHTML =
      tile(money(s.revenue_cents), 'Revenue', p && delta(perDay(s.revenue_cents, days), perDay(p.revenue_cents, p.open_days), p.p.revenue)) +
      tile(s.orders, 'Orders', p && delta(perDay(s.orders, days), perDay(p.orders, p.open_days), p.p.orders)) +
      tile(s.items, 'Items sold', p && delta(perDay(s.items, days), perDay(p.items, p.open_days), p.p.items)) +
      tile(s.orders ? money(s.avg_order_cents) : '—', 'Avg order',
        p && s.orders && p.orders && delta(s.avg_order_cents, p.revenue_cents / p.orders, p.p.avg_order)) +
      tile(s.orders ? s.items_per_order.toFixed(1) : '—', 'Items / order',
        p && s.orders && p.orders && delta(s.items_per_order, p.items / p.orders, p.p.items_per_order)) +
      tile(s.orders || s.refunded ? Math.round(s.refund_rate * 100) + '%' : '—', 'Refunded (' + s.refunded + ')');

    var notes = [];
    if (days && s.orders) {
      notes.push('Averages ' + money(s.revenue_cents / days) + ' and ' + (s.orders / days).toFixed(1) + ' orders a day across ' +
        plural(days, closed.any ? 'open day' : 'day') + '.');
    }
    var before = range.days === 1 ? 'the day before' : 'the ' + range.days + ' days before';
    if (p) {
      notes.push('Arrows compare with ' + closureLabel(p) + ', ' + before + (closed.any ? ', per open day' : '') + '.');
      if (anySig) notes.push('* means p &lt; 0.05.');
    }
    else if (range.days) notes.push('A comparison with ' + before + ' shows once sales go back that far.');
    if (s.abandoned) notes.push(plural(s.abandoned, 'checkout') + ' started but never paid.');
    document.getElementById('insNotes').innerHTML = notes.map(function(t) { return '<p class="hint">' + t + '</p>'; }).join('');
  }

  // Bars cover just the hours that had sales (at least 6 wide), so a fridge
  // that only sells at lunch and dinner isn't squeezed into 24 slivers.
  function renderHours(hours, days) {
    var active = hours.filter(function(h) { return h.orders > 0; });
    if (!active.length) { hourChart.render([], 'No sales in this range yet.'); return; }
    var lo = active[0].hour;
    var hi = active[active.length - 1].hour;
    while (hi - lo < 5) {
      if (hi < 23) hi++;
      if (hi - lo < 5 && lo > 0) lo--;
    }
    var peak = active.reduce(function(p, h) { return h.orders > p.orders ? h : p; });
    var span = hours.slice(lo, hi + 1);
    function perDay(n) { return days ? (n / days).toFixed(1) : '0'; }
    hourChart.render(span.map(function(h) {
      return {
        value:   h.orders,
        strong:  h.hour === peak.hour,
        label:   span.length <= 8 || h.hour % 3 === 0 ? hourTick(h.hour) : '',
        readout: hourSpan(h.hour) + ': ' + plural(h.orders, 'order') + ' (' + perDay(h.orders) + ' a day)',
      };
    }), 'Busiest: ' + hourSpan(peak.hour) + ', ' + perDay(peak.orders) + ' orders a day');
  }

  // Averaged per occurrence of each weekday, since a 30-day range has more
  // of some weekdays than others. Closed weekdays are left off.
  function renderWeekdays(rows, closed) {
    rows = rows.filter(function(d) { return closed.days.indexOf(d.dow) === -1; });
    var avg  = rows.map(function(d) { return d.days ? d.orders / d.days : 0; });
    var peak = avg.reduce(function(p, v, i) { return v > avg[p] ? i : p; }, 0);
    if (!avg[peak]) { dowChart.render([], 'No sales in this range yet.'); return; }
    dowChart.render(rows.map(function(d, i) {
      return {
        value:   avg[i],
        strong:  i === peak,
        label:   DOW_SHORT[d.dow - 1],
        readout: DOW_PLURAL[d.dow - 1] + ': ' + avg[i].toFixed(1) + ' orders on average (' + d.orders + ' total)',
      };
    }), 'Busiest: ' + DOW_PLURAL[rows[peak].dow - 1] + ', ' + avg[peak].toFixed(1) + ' orders on average');
  }

  // The "Forgot something?" step over the range: what it added to paid
  // orders, how often an order took something from it, and how often a
  // customer who saw it left without going on to pay. Hidden while the step
  // is off and has nothing to show for the range.
  function renderSuggestStats(sg, revenueCents, range) {
    var cardEl = document.getElementById('sgCard');
    var any    = sg.visits > 0 || sg.orders > 0;
    cardEl.hidden = !any && !sg.test && !sg.enabled;
    if (cardEl.hidden) return;
    renderHoldout(sg.test, sg.holdout_on, sg.holdout_since);
    function pct(n, d) { return d ? Math.round(n / d * 100) + '%' : '—'; }
    function tile(value, label, sub) {
      return '<div class="tile"><div class="tile-num">' + value + '</div><div class="stat-label">' + label + '</div>' +
        '<div class="tile-sub">' + sub + '</div></div>';
    }
    var left = sg.visits - sg.checked_out;
    document.getElementById('sgTiles').innerHTML = !any ? '<p class="empty">Not shown in this range.</p>' :
      tile(money(sg.revenue_cents), 'Extra sales',
        plural(sg.units, 'item') + (revenueCents ? ' · ' + pct(sg.revenue_cents, revenueCents) + ' of revenue' : '')) +
      tile(pct(sg.took, sg.orders), 'Took a suggestion', sg.took + ' of ' + plural(sg.orders, 'paid order')) +
      tile(pct(left, sg.visits), 'Left at the step', sg.visits ? left + ' of ' + plural(sg.visits, 'visit') : 'No visits recorded');

    var sections = any ? sg.sections : [];
    document.getElementById('sgSectionsBox').hidden = !sections.length;
    document.getElementById('sgSections').innerHTML = sections.map(function(s) {
      return '<div class="fc-row">' +
        '<div><div class="fc-name">' + (s.key === 'together' ? '<span class="sg-star" aria-hidden="true">★</span> ' : '') + escapeAttr(s.name) + '</div>' +
        '<div class="item-price">Shown in ' + plural(s.visits, 'visit') + '</div></div>' +
        '<span class="fc-eta">' + s.units + ' added' + (s.units ? ' · ' + money(s.revenue_cents) : '') + '</span>' +
      '</div>';
    }).join('');

    var items = any ? sg.items : [];
    document.getElementById('sgItemsBox').hidden = !items.length;
    document.getElementById('sgItems').innerHTML = items.map(function(it) {
      return '<li><span>' + escapeAttr(it.item_name) + '</span><span class="num">' + it.units + ' · ' + money(it.revenue_cents) + '</span></li>';
    }).join('');

    var notes = [];
    if (any) {
      if (sg.visits) {
        notes.push('Seen in ' + plural(sg.visits, 'visit') + ': ' + sg.checked_out + ' went on to checkout and ' + sg.paid_visits + ' paid.');
      }
      notes.push('Extra sales are suggested items customers added after seeing them, on the step or back on the menu, in paid orders. Some might have been bought anyway.');
      var since = sg.visits_since;
      if (!since || (range.from && range.from < since)) {
        notes.push(!since ? 'Visits, and so who left at the step, start being recorded once this update is live.'
          : 'Visits, and so who left at the step, are recorded from ' + dayDate(since).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + '.');
      }
    }
    document.getElementById('sgNotes').innerHTML = notes.map(function(t) { return '<p class="hint">' + t + '</p>'; }).join('');
  }

  // The holdout test since it was first turned on, whatever the range: the
  // customers who saw the step against those it was kept from at random (a
  // customer is a visit that tapped Pay with something to suggest), and the
  // verdict on what they spent. Shown while the test is on or has results.
  function renderHoldout(t, on, since) {
    var box = document.getElementById('sgTestBox');
    box.hidden = !t && !on;
    if (box.hidden) return;
    var el = document.getElementById('sgTest');
    var started = since ? dayDate(since).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null;
    var status = on ? 'On' + (started ? ' since ' + started : '') : 'Paused: everyone sees the step';
    if (!t) {
      el.innerHTML = '<p class="empty">' + status + '. No customers in the test yet: each one counts from two hours after they tap Pay.</p>';
      return;
    }
    var a = t.shown;
    var b = t.held;
    function per(n, d) { return d ? n / d : null; }
    function row(label, x, y, show) {
      return '<span class="ho-label">' + label + '</span><span>' + (x === null ? '—' : show(x)) + '</span><span>' +
        (y === null ? '—' : show(y)) + '</span>';
    }
    function pctOf(v) { return Math.round(v * 100) + '%'; }
    var html = '<div class="ho-grid">' +
      '<span class="ho-head"></span><span class="ho-head">Saw it</span><span class="ho-head">Skipped</span>' +
      row('Customers', a.visits, b.visits, String) +
      row('Paid', per(a.paid, a.visits), per(b.paid, b.visits), pctOf) +
      row('Items each', per(a.items, a.visits), per(b.items, b.visits), function(v) { return v.toFixed(2); }) +
      row('Spend each', per(a.revenue_cents, a.visits), per(b.revenue_cents, b.visits), money) +
      '</div>';

    var starred = false;
    var verdict;
    if (!t.balanced) {
      verdict = 'Something&rsquo;s wrong with the test: the share of customers who skipped the step is too far from 1 in ' +
        Math.round(1 / t.share) + ' to be chance, so its figures can&rsquo;t be trusted.';
    } else if (t.p === null) {
      verdict = 'Too early to tell: the comparison starts once each group has ' + t.min_each + ' customers (' +
        a.visits + ' saw the step and ' + b.visits + ' skipped it so far).';
    } else {
      var cents = Math.round(t.estimate_cents);
      var pct   = t.base_cents > 0 ? Math.round(t.estimate_cents / t.base_cents * 100) : 0;
      var size  = money(Math.abs(cents)) + (pct ? ' (' + (pct > 0 ? '+' : '−') + Math.abs(pct) + '%)' : '');
      // The star is for the direction the evidence was strongest in; if the
      // figure has since swung the other way, it isn't an answer.
      if (cents && isSig(t.p) && Math.sign(cents) === t.direction) {
        starred = true;
        verdict = (cents > 0 ? 'The step adds about ' : 'The step costs about ') + size + '* per customer.';
      } else {
        verdict = (on ? 'No clear answer yet: ' : 'No clear answer: ') + 'customers who saw the step spent ' +
          (cents ? 'about ' + size + (cents > 0 ? ' more' : ' less') : 'about the same') + ' each, which could be chance.';
      }
    }
    el.innerHTML = html + '<p class="wx-verdict">' + verdict + '</p>' +
      '<p class="hint" style="margin:0.6rem 0 0">' + status + '. ' + (on ? '' : 'While it&rsquo;s on, ') + '1 in ' + Math.round(1 / t.share) +
      ' customers who&rsquo;d see the step skip it, picked at random. Each counts from two hours after they tap Pay; ' +
      'Spend each counts those who didn&rsquo;t pay as $0. The verdict is fair however often you check.' +
      (starred ? ' * means p &lt; 0.05.' : '') + '</p>';
  }

  function renderTopItems(rows, totalItems, pairs) {
    document.getElementById('topItems').innerHTML = rows.length
      ? rows.map(function(r, i) {
          var share = totalItems ? r.quantity / totalItems * 100 : 0;
          return '<li class="top-row">' +
            '<div class="top-head">' +
              '<span><span class="top-rank">' + (i + 1) + '</span> ' + escapeAttr(r.item_name) + '</span>' +
              '<span class="num">' + r.quantity + ' sold · ' + Math.round(share) + '% · ' + money(r.revenue_cents) + '</span>' +
            '</div>' +
            '<div class="share' + (i === 0 ? ' first' : '') + '"><span style="width:' + share.toFixed(1) + '%"></span></div>' +
          '</li>';
        }).join('')
      : '<li class="empty">No sales in this range yet.</li>';
    document.getElementById('pairsBox').hidden = !pairs.length;
    document.getElementById('pairs').innerHTML = pairs.map(function(p) {
      return '<li><span>' + escapeAttr(p.a) + ' + ' + escapeAttr(p.b) + '</span><span class="num">' + plural(p.orders, 'order') + '</span></li>';
    }).join('');
  }

  function clockTime(minute) {
    var h = Math.floor(minute / 60) % 24;
    var m = minute % 60;
    return (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM');
  }

  // Days counts both days an item sold out and days it spent sold out from
  // open to close, having never been restocked.
  function renderSellouts(so, closed) {
    var dayWord = closed.any ? 'open day' : 'day';
    var since   = so.tracked_since && dayDate(so.tracked_since).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    document.getElementById('selloutHint').textContent = !so.open_days ? ''
      : so.partial ? 'Out of ' + plural(so.open_days, dayWord) + ' since tracking started on ' + since + '.'
      : 'Out of the ' + plural(so.open_days, dayWord) + ' in the last ' + so.days + ' days.';
    document.getElementById('sellouts').innerHTML = so.items.length ? so.items.map(function(it) {
      var detail = [];
      if (it.usual_minute !== null) {
        detail.push(it.days_sold_out === 1
          ? 'Ran out at ' + clockTime(it.usual_minute)
          : 'Usually ran out around ' + clockTime(Math.round(it.usual_minute / 15) * 15));
      }
      if (it.days_out_all_day) detail.push((detail.length ? 'out' : 'Out') + ' all day on ' + plural(it.days_out_all_day, 'day'));
      return '<div class="fc-row">' +
        '<div><div class="fc-name">' + escapeAttr(it.item_name) + '</div><div class="item-price">' + detail.join(' · ') + '</div></div>' +
        '<span class="fc-eta low">' + plural(it.days_sold_out + it.days_out_all_day, 'day') + '</span>' +
      '</div>';
    }).join('') : '<p class="empty">Nothing sold out in the last ' + so.days + ' days.</p>';
  }

  function renderForecast(f) {
    var someClosed = f.open_days < f.window_days;
    document.getElementById('forecastHint').textContent =
      'Based on sales over the last ' + plural(f.window_days, 'day') + (someClosed ? ' (' + f.open_days + ' open)' : '') + '.';
    // Soonest to run out first; items with no recent sales last.
    var rows = f.items.slice().sort(function(a, b) {
      var da = a.stock <= 0 ? -1 : a.days_left === null ? Infinity : a.days_left;
      var db = b.stock <= 0 ? -1 : b.days_left === null ? Infinity : b.days_left;
      return da - db || a.name.localeCompare(b.name);
    });
    document.getElementById('forecast').innerHTML = rows.length ? rows.map(function(it) {
      var eta, cls = '';
      if (it.stock <= 0)               { eta = 'Out of stock'; cls = ' oos'; }
      else if (it.days_left === null)  { eta = 'No recent sales'; cls = ' muted'; }
      else if (it.days_left > 30)      { eta = '30+ days'; }
      else if (it.days_left < 1)       { eta = 'Under a day'; cls = ' low'; }
      else {
        var d = Math.round(it.days_left);
        eta = '~' + plural(d, 'day');
        // Urgency goes by trading days, so stock that won't see Monday out
        // is still flagged on a Friday before a closed weekend.
        if (it.open_days_left <= 2) cls = ' low';
      }
      return '<div class="fc-row">' +
        '<div><div class="fc-name">' + escapeAttr(it.name) + '</div>' +
        '<div class="item-price">' + it.stock + ' left' +
          (it.sold ? ' · ' + it.per_day.toFixed(1) + (someClosed ? ' sold per open day' : ' sold a day') : '') + '</div></div>' +
        '<span class="fc-eta' + cls + '">' + eta + '</span>' +
      '</div>';
    }).join('') : '<p class="empty">No active items.</p>';
  }

  // ── Open days ───────────────────────────────────────────────────────────────
  // In the Device tab's Store card. Saved as soon as a day is tapped; filled
  // in by loadSettings.

  var closedDays   = [];      // ISO weekdays, 1 = Mon … 7 = Sun
  var savingDays   = false;
  var openDayChips = document.getElementById('openDayChips');
  var openDaysMsg  = document.getElementById('openDaysMsg');

  function renderOpenDays() {
    openDayChips.innerHTML = DOW_SHORT.map(function(name, i) {
      var open = closedDays.indexOf(i + 1) === -1;
      return '<button class="chip' + (open ? ' active' : '') + '" data-dow="' + (i + 1) + '" aria-pressed="' + open + '">' + name + '</button>';
    }).join('');
  }

  openDayChips.addEventListener('click', function(e) {
    var chip = e.target.closest('.chip');
    if (!chip || savingDays) return;
    var dow  = parseInt(chip.getAttribute('data-dow'), 10);
    var prev = closedDays;
    var next = prev.indexOf(dow) === -1
      ? prev.concat(dow)
      : prev.filter(function(d) { return d !== dow; });
    if (next.length === 7) { flashMsg(openDaysMsg, 'msg err', 'At least one day has to stay open.', 4000); return; }
    closedDays = next;
    savingDays = true;
    renderOpenDays();
    api('PATCH', '/admin/settings', { closed_days: next }).then(function(d) {
      closedDays = d.settings.closed_days;
    }).catch(function(err) {
      closedDays = prev;
      flashMsg(openDaysMsg, 'msg err', err.message, 5000);
    }).finally(function() {
      savingDays = false;
      renderOpenDays();
    });
  });

  // ── Closed dates ────────────────────────────────────────────────────────────
  // One-off closures (vacations, holidays) in the Store card, as date ranges.
  // The whole list is saved on each add or remove.

  var closedDates      = [];      // [{ from, to }], 'YYYY-MM-DD', sorted by from
  var savingDates      = false;
  var showAllPast      = false;
  var CLOSED_PAST_SHOWN = 3;      // past closures listed before "Show earlier"
  var closedDatesList  = document.getElementById('closedDatesList');
  var closedDatesMsg   = document.getElementById('closedDatesMsg');
  var closedFrom       = document.getElementById('closedFrom');
  var closedTo         = document.getElementById('closedTo');
  var closedAddBtn     = document.getElementById('closedAddBtn');

  function storeToday() {
    return new Intl.DateTimeFormat('en-CA', storeTz ? { timeZone: storeTz } : {}).format(new Date());
  }

  // "Thu, Dec 24, 2026", "Dec 24 – 31, 2026" or "Dec 24, 2026 – Jan 2, 2027".
  function closureLabel(r) {
    var a = dayDate(r.from);
    var b = dayDate(r.to);
    if (r.from === r.to) return a.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    var sameYear = a.getFullYear() === b.getFullYear();
    return a.toLocaleDateString('en-US', sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }) +
      ' – ' + b.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function closureDays(r) { return Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86400000) + 1; }

  // Current and upcoming closures first, soonest first, then the latest past
  // ones.
  function renderClosedDates() {
    var today    = storeToday();
    var sorted   = closedDates.slice().sort(function(a, b) { return a.from < b.from ? -1 : a.from > b.from ? 1 : 0; });
    var ahead    = sorted.filter(function(r) { return r.to >= today; });
    var past     = sorted.filter(function(r) { return r.to < today; }).reverse();
    var hidden   = showAllPast ? 0 : Math.max(past.length - CLOSED_PAST_SHOWN, 0);
    var shown    = ahead.concat(past.slice(0, past.length - hidden));
    closedDatesList.innerHTML = shown.map(function(r) {
      var when = r.to < today ? 'Past' : r.from <= today ? 'Closed now' : 'Coming up';
      return '<div class="fc-row' + (r.to < today ? ' past' : '') + '">' +
        '<div><div class="fc-name">' + closureLabel(r) + '</div>' +
        '<div class="item-price">' + plural(closureDays(r), 'day') + ' · ' + when + '</div></div>' +
        '<button class="sm-btn danger" data-from="' + r.from + '" data-to="' + r.to + '">Remove</button>' +
      '</div>';
    }).join('') + (hidden ? '<div class="fc-row"><button class="sm-btn" id="closedShowAll">Show ' + plural(hidden, 'earlier closure') + '</button></div>' : '');
  }

  function saveClosedDates(next, done) {
    savingDates = closedAddBtn.disabled = true;
    api('PATCH', '/admin/settings', { closed_dates: next }).then(function(d) {
      closedDates = d.settings.closed_dates;
      renderClosedDates();
      if (done) done();
    }).catch(function(err) {
      flashMsg(closedDatesMsg, 'msg err', err.message, 6000);
    }).finally(function() {
      savingDates = closedAddBtn.disabled = false;
    });
  }

  closedFrom.addEventListener('change', function() {
    closedTo.min = closedFrom.value;
    if (closedTo.value && closedTo.value < closedFrom.value) closedTo.value = '';
  });

  closedAddBtn.addEventListener('click', function() {
    var r = { from: closedFrom.value, to: closedTo.value || closedFrom.value };
    if (!r.from) { flashMsg(closedDatesMsg, 'msg err', 'Pick the first closed day.', 4000); return; }
    if (r.to < r.from) { flashMsg(closedDatesMsg, 'msg err', 'The last day can’t be before the first.', 4000); return; }
    saveClosedDates(closedDates.concat(r), function() {
      closedFrom.value = closedTo.value = '';
      closedTo.min = '';
      flashMsg(closedDatesMsg, 'msg ok', 'Closed ' + closureLabel(r) + '.', 4000);
    });
  });

  closedDatesList.addEventListener('click', function(e) {
    var b = e.target.closest('button');
    if (!b || savingDates) return;
    if (b.id === 'closedShowAll') { showAllPast = true; renderClosedDates(); return; }
    var from = b.getAttribute('data-from');
    var to   = b.getAttribute('data-to');
    if (!confirm('Remove the closure for ' + closureLabel({ from: from, to: to }) + '? Those days will count as open again.')) return;
    saveClosedDates(closedDates.filter(function(r) { return r.from !== from || r.to !== to; }));
  });

  // ── Weather ─────────────────────────────────────────────────────────────────

  var WX_MIN_DAYS  = 5;    // days needed on each side of a comparison
  var WX_MIN_BAND  = 3;    // days a temperature band needs before it's charted
  var WX_MIN_UNITS = 10;   // units an item needs to have sold to be compared
  var wxTempChart  = barChart(document.getElementById('wxTempChart'), document.getElementById('wxTempReadout'));
  // Orders on rainy days against dry days of the same weekday (-0.3 = 30%
  // fewer), once there's enough to say.
  var rainEffect   = null;
  var rainSig      = false;   // and whether that's unlikely to be chance

  function wxIcon(short) {
    var s = short.toLowerCase();
    if (/thunder/.test(s))              return '⛈️';
    if (/snow|sleet|flurr|ice/.test(s)) return '🌨️';
    if (/rain|shower|drizzle/.test(s))  return '🌧️';
    if (/fog|haze|smoke/.test(s))       return '🌫️';
    if (/mostly (sunny|clear)/.test(s)) return '🌤️';
    if (/partly/.test(s))               return '⛅';
    if (/cloud/.test(s))                return '☁️';
    if (/sunny|clear/.test(s))          return '☀️';
    return '🌡️';
  }

  // A band of daily highs: from/to in °F, either open-ended (null).
  function bandLabel(b) { return b.from === null ? '&lt;' + b.to + '°' : b.to === null ? b.from + '°+' : b.from + 's'; }
  function bandName(b) {
    return b.from === null ? 'highs under ' + b.to + '°F' : b.to === null ? 'highs of ' + b.from + '°F or more' : 'highs in the ' + b.from + 's';
  }

  // A change as "+12%" / "−8%", colored, or a dash with nothing to compare.
  // p: its p-value, for a * when it's unlikely to be chance.
  function pctChange(cur, base, p) {
    if (!base) return '<span class="chg">—</span>';
    var pct = Math.round((cur / base - 1) * 100);
    return '<span class="chg' + (pct > 0 ? ' up' : pct < 0 ? ' down' : '') + '">' + (pct > 0 ? '+' : pct < 0 ? '−' : '') + Math.abs(pct) + '%' +
      (pct !== 0 ? sigMark(p) : '') + '</span>';
  }

  // "12% fewer orders than <than>" (with a * if p says it's unlikely to be
  // chance), or "about as many orders as <than>" within 5%.
  function vs(effect, what, than, p) {
    var pct = Math.round(effect * 100);
    return Math.abs(pct) < 5 ? 'about as many ' + what + ' as ' + than
      : Math.abs(pct) + '%' + sigMark(p) + ' ' + (pct < 0 ? 'fewer ' : 'more ') + what + ' than ' + than;
  }

  // The Store card's line saying where weather comes from.
  function renderWeatherPlace(loc) {
    document.getElementById('wxPlace').textContent = !loc ? 'Not set'
      : (loc.zip ? loc.zip + ' · ' : '') + (loc.place ? loc.place + ' · ' : '') + loc.station_name + ' (' + loc.station + ')';
  }

  // The Weather view: a prompt until a location is set, then the forecast,
  // recent days and the comparisons.
  function renderWeather(w, closed) {
    var set = Boolean(w.location);
    rainEffect = null;
    rainSig    = false;
    document.getElementById('wxSetupCard').hidden  = set;
    document.getElementById('wxRecentCard').hidden = !set || !w.recent.length;
    document.getElementById('wxStatsCard').hidden  = !set;
    if (!set) return;
    renderWeatherPlace(w.location);
    var since = w.recorded_since && dayDate(w.recorded_since).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    document.getElementById('wxHint').textContent = !since ? 'Recording the past week’s weather from ' + w.location.station + '…'
      : 'Covers the ' + plural(w.rain.dry_days + w.rain.wet_days, closed.any ? 'open day' : 'day') + ' recorded since ' + since + '. ' +
        'Each day is compared with days on the same weekday, so a busy Friday isn’t put down to the weather.';
    renderRecentWeather(w.recent);
    wxStars = false;
    renderRain(w);
    renderTempBands(w.bands);
    renderWeatherItems(w);
    document.getElementById('wxSigNote').hidden = !wxStars;
  }

  // Takes you to the weather location setting (Device → Store).
  document.getElementById('wxSetupBtn').addEventListener('click', function() {
    showDeviceView('store');
    location.hash = 'device';
    setTimeout(function() { document.getElementById('wxPlace').scrollIntoView({ block: 'center' }); }, 50);
  });

  // The last 7 open days one by one: useful before there's enough for averages.
  function renderRecentWeather(days) {
    document.getElementById('wxRecent').innerHTML = days.map(function(d) {
      var date  = dayDate(d.day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      var icon  = d.wet ? (/snow|sleet/i.test(d.summary || '') ? '🌨️' : '🌧️') : wxIcon(d.summary || '');
      var wx    = !d.recorded ? '<span class="wx-none">No weather</span>'
        : icon + (d.temp_max_f === null ? '' : ' ' + Math.round(d.temp_max_f) + '°');
      var title = !d.recorded ? 'No weather recorded for this day'
        : (d.summary || '') + (d.wet_hours ? ', rain or snow in ' + plural(d.wet_hours, 'hour') : '');
      return '<li title="' + escapeAttr(title) + '"><span>' + date + '</span><span>' + wx + '</span>' +
        '<span class="num">' + plural(d.orders, 'order') + '</span></li>';
    }).join('');
  }

  // Rainy days against dry days of the same weekday (only weekdays with at
  // least w.min_same_weekday dry days count), once enough rainy days match.
  function renderRain(w) {
    var r = w.rain;
    var c = r.compared;
    var html;
    function row(label, perDay) {
      return '<li><span>' + label + '</span><span class="num">' + perDay.toFixed(1) + ' orders a day</span></li>';
    }
    if (c.days >= WX_MIN_DAYS && c.expected) {
      rainEffect = c.actual / c.expected - 1;
      rainSig    = isSig(c.p);
      html = '<ul class="wx-list">' +
          row('🌧️ Rainy days', c.actual / c.days) +
          row('☀️ Dry days', c.expected / c.days) +
        '</ul>' +
        '<p class="wx-verdict">Rainy days average ' + vs(rainEffect, 'orders', 'dry days of the same weekday', c.p) + '.</p>' +
        '<p class="wx-sub">From ' + plural(c.days, 'rainy day') + ' and the ' + plural(c.base_days, 'dry day') + ' on the same weekdays.</p>';
    } else {
      html = '<p class="empty">So far ' + plural(r.dry_days, 'dry day') + ' and ' + plural(r.wet_days, 'rainy day') + '. ' +
        'They&rsquo;re compared once ' + WX_MIN_DAYS + ' rainy days fall on a weekday with at least ' + w.min_same_weekday +
        ' dry days to compare with (' + c.days + ' so far).</p>';
    }
    document.getElementById('wxRain').innerHTML = html + '<p class="hint" style="margin:0.6rem 0 0">Rainy means rain or snow in at least ' +
      w.rainy_hours + ' hours between ' + hour12(w.daytime[0]) + ' and ' + hour12(w.daytime[1]) + '.</p>';
  }

  // Each item's units on rainy days against dry days of the same weekday, and
  // on warmer days against cooler ones, once it has sold enough and enough
  // days have a match.
  function renderWeatherItems(w) {
    function ready(g) { return g.days >= WX_MIN_DAYS && g.expected > 0; }
    var rows = w.items.filter(function(it) {
      return it.units >= WX_MIN_UNITS && (ready(it.wet) || ready(it.warm));
    });
    document.getElementById('wxItemsBox').hidden = !rows.length;
    if (!rows.length) return;

    // Call out the biggest swing, if it's a real one.
    var top = null;
    rows.forEach(function(it) {
      [['wet', 'on rainy days'], ['warm', 'on days of ' + w.warm_from + '°F or more']].forEach(function(c) {
        var g = it[c[0]];
        if (!ready(g)) return;
        var e = g.actual / g.expected - 1;
        if (Math.abs(e) >= 0.15 && (!top || Math.abs(e) > Math.abs(top.e))) top = { name: it.name, e: e, when: c[1], p: g.p };
      });
    });

    function cell(g) { return ready(g) ? pctChange(g.actual, g.expected, g.p) : '<span class="chg">—</span>'; }
    document.getElementById('wxItems').innerHTML =
      (top ? '<p class="wx-verdict" style="margin:0 0 0.6rem">' + escapeAttr(top.name) + ' sells ' + Math.round(Math.abs(top.e) * 100) + '%' + sigMark(top.p) + ' ' +
        (top.e < 0 ? 'less ' : 'more ') + top.when + '.</p>' : '') +
      '<div class="wx-items head"><span></span><span>Rain</span><span>' + w.warm_from + '°F+</span></div>' +
      rows.map(function(it) {
        return '<div class="wx-items"><span>' + escapeAttr(it.name) + '</span>' + cell(it.wet) + cell(it.warm) + '</div>';
      }).join('') +
      '<p class="hint" style="margin:0.6rem 0 0">Units sold on rainy days against dry days of the same weekday, and on days reaching ' +
      w.warm_from + '°F (the warmer half of days recorded) against cooler days of the same weekday. Each item counts from its first sale.</p>';
  }

  // Each band of daily highs as orders against the usual for the weekday
  // (each day against the other days on its weekday), so 1.1 = 10% more.
  function renderTempBands(allBands) {
    var tempBox = document.getElementById('wxTempBox');
    var bands = allBands.filter(function(b) { return b.days >= WX_MIN_BAND && b.expected > 0; });
    tempBox.hidden = bands.length < 2;
    if (bands.length < 2) return;
    var ratio = bands.map(function(b) { return b.orders / b.expected; });
    var peak  = ratio.reduce(function(p, v, i) { return v > ratio[p] ? i : p; }, 0);
    var usual = 'usual for the weekday';
    wxTempChart.render(bands.map(function(b, i) {
      return {
        value:   ratio[i],
        strong:  i === peak,
        label:   bandLabel(b) + (Math.round((ratio[i] - 1) * 100) !== 0 ? sigMark(b.p) : ''),
        readout: 'H' + bandName(b).slice(1) + ': ' + vs(ratio[i] - 1, 'orders', usual, b.p) + ' · ' + plural(b.days, 'day'),
      };
    }), 'Busiest with ' + bandName(bands[peak]) + ': ' + vs(ratio[peak] - 1, 'orders', usual, bands[peak].p));
  }

  // The next five days on the Weather view, and a line on the restock
  // forecast saying what rain has meant for sales when it's likely on an
  // open day (only when that's unlikely to be chance: it's advice).
  function renderWeatherStrip(w, closed) {
    var days = (w.forecast || []).slice(0, 5);
    function shut(d) { return closed.days.indexOf(d.dow) !== -1 || closed.dates.indexOf(d.date) !== -1; }
    document.getElementById('wxForecastCard').hidden = !days.length;
    document.getElementById('wxStrip').innerHTML = days.map(function(d) {
      var isShut = shut(d);
      return '<div class="wx-day' + (isShut ? ' closed' : '') + '" title="' + escapeAttr(d.short) + '">' +
        '<b>' + (d.is_today ? 'Today' : DOW_SHORT[d.dow - 1]) + '</b>' +
        '<span class="wx-icon" aria-hidden="true">' + wxIcon(d.short) + '</span>' +
        '<span class="wx-temp">' + d.temp_f + '°</span>' +
        '<span class="wx-rain' + (isShut || d.rain_chance < 20 ? ' dry' : '') + '">' + (isShut ? 'Closed' : d.rain_chance + '%') + '</span>' +
      '</div>';
    }).join('');

    var rainy = days.filter(function(d) { return !shut(d) && d.rain_chance >= 50; });
    var note  = '';
    if (rainy.length && rainEffect !== null && rainSig && Math.abs(rainEffect) >= 0.1) {
      var pct = Math.round(Math.abs(rainEffect) * 100);
      note = 'Rain likely ' + rainy.map(function(d) { return d.is_today ? 'today' : DOW_SHORT[d.dow - 1]; }).join(', ') + '. ' +
        'Rainy days have averaged ' + pct + '% ' + (rainEffect < 0 ? 'fewer orders, so stock may last longer' : 'more orders, so stock may run out sooner') +
        ' than shown.';
    }
    document.getElementById('wxNote').textContent = note;
  }

  var wxMsg     = document.getElementById('wxMsg');
  var wxHereBtn = document.getElementById('wxHereBtn');
  var wxSaveBtn = document.getElementById('wxSaveBtn');
  var wxZip     = document.getElementById('wxZip');

  // where: { zip } or { lat, lon }
  function saveWeatherLocation(where) {
    wxHereBtn.disabled = wxSaveBtn.disabled = true;
    flashMsg(wxMsg, 'msg', 'Looking that up with the National Weather Service…', 0);
    api('PUT', '/admin/weather/location', where).then(function(d) {
      wxZip.value = '';
      renderWeatherPlace(d.location);
      flashMsg(wxMsg, 'msg ok', 'Saved. The past week’s weather is being recorded now; see Insights → Weather.', 8000);
    }).catch(function(e) {
      flashMsg(wxMsg, 'msg err', e.message, 8000);
    }).finally(function() {
      wxHereBtn.disabled = wxSaveBtn.disabled = false;
    });
  }

  wxHereBtn.addEventListener('click', function() {
    if (!navigator.geolocation) { flashMsg(wxMsg, 'msg err', 'This browser can’t share its location. Enter the ZIP code instead.', 6000); return; }
    flashMsg(wxMsg, 'msg', 'Finding this phone…', 0);
    navigator.geolocation.getCurrentPosition(function(pos) {
      saveWeatherLocation({ lat: pos.coords.latitude, lon: pos.coords.longitude });
    }, function(err) {
      flashMsg(wxMsg, 'msg err', (err.code === 1 ? 'Location access was turned down.' : 'Couldn’t find this phone.') + ' Enter the ZIP code instead.', 8000);
    }, { timeout: 15000, maximumAge: 60000 });
  });

  // A ZIP (ZIP+4 is fine), or "lat, lon" pasted from a map app.
  function saveTypedLocation() {
    var v      = wxZip.value.trim();
    var zip    = v.match(/^(\\d{5})(-\\d{4})?$/);
    var coords = v.match(/^(-?\\d+(?:\\.\\d+)?)\\s*[,\\s]\\s*(-?\\d+(?:\\.\\d+)?)$/);
    if (zip)         saveWeatherLocation({ zip: zip[1] });
    else if (coords) saveWeatherLocation({ lat: parseFloat(coords[1]), lon: parseFloat(coords[2]) });
    else flashMsg(wxMsg, 'msg err', 'Enter a 5-digit ZIP code.', 6000);
  }
  wxSaveBtn.addEventListener('click', saveTypedLocation);
  wxZip.addEventListener('keydown', function(e) { if (e.key === 'Enter') saveTypedLocation(); });

  // ── Orders ──────────────────────────────────────────────────────────────────

  var orderFilter  = '';   // comma-separated statuses; '' = all
  var orderList    = [];   // what the Orders tab is showing
  var ordersMore   = false;
  var openOrders   = {};   // ids of expanded cards, kept across refreshes
  var orderHistory = {};   // id → activity rows, fetched while its card is open
  var orderReq     = 0;    // lets a newer request drop an older one's response
  var latestOrders = [];   // Home's read-only list

  function ordersQuery(limit, before) {
    return '/admin/orders?limit=' + limit +
      (orderFilter ? '&status=' + orderFilter : '') +
      (before ? '&before=' + encodeURIComponent(before) : '');
  }

  // Refetches everything already on screen (at least a page) so the periodic
  // refresh doesn't drop pages added with Load more. Past the API's cap of 50
  // it leaves the list alone rather than cut it short.
  function refreshOrders() {
    if (orderList.length > 50) return;
    var limit = Math.max(ORDER_PAGE, orderList.length);
    var req   = ++orderReq;
    api('GET', ordersQuery(limit)).then(function(rows) {
      if (req !== orderReq) return;
      orderList  = rows;
      ordersMore = rows.length === limit;
      renderOrders();
      Object.keys(openOrders).forEach(loadOrderHistory);
    }).catch(function() {});
  }

  function loadOrderHistory(id) {
    api('GET', '/admin/orders/' + id + '/activity').then(function(rows) {
      orderHistory[id] = rows;
      if (openOrders[id]) renderOrders();
    }).catch(function() {});
  }

  function refreshLatestOrders() {
    api('GET', '/admin/orders?limit=5').then(function(rows) {
      latestOrders = rows;
      renderLatestOrders();
    }).catch(function() {});
  }

  function renderOrders() {
    document.getElementById('ordersList').innerHTML = orderList.length
      ? orderList.map(function(o) { return orderCardHtml(o, true); }).join('')
      : '<p class="empty">' + (orderFilter ? 'No matching orders.' : 'No orders yet.') + '</p>';
    document.getElementById('loadMoreBtn').hidden = !ordersMore;
  }

  function renderLatestOrders() {
    document.getElementById('latestOrders').innerHTML = latestOrders.length
      ? latestOrders.map(function(o) { return orderCardHtml(o, false); }).join('')
      : '<p class="empty">No orders yet.</p>';
  }

  function itemsSubtotal(o) {
    return (o.items || []).reduce(function(sum, it) { return sum + it.quantity * it.unit_price_cents; }, 0);
  }

  // What Square actually charged (with tax). Same fallback as the refund route.
  function orderTotal(o) {
    return o.total_cents != null ? o.total_cents : itemsSubtotal(o);
  }

  function orderCardHtml(o, interactive) {
    var lines   = o.items || [];
    var summary = lines.length
      ? lines.map(function(it) { return it.quantity + '&times; ' + escapeAttr(it.item_name); }).join(', ')
      : '&#x2014;';
    var open = interactive && openOrders[o.id];
    var main =
      '<span class="order-top">' +
        '<span class="badge ' + o.status + '">' + o.status.replace(/_/g, ' ') + '</span>' +
        (o.sandbox ? '<span class="badge test">test</span>' : '') +
        '<span class="order-total">' + money(orderTotal(o)) + '</span>' +
        '<span class="order-time">' + orderTime(o.created_at) + '</span>' +
        (interactive ? '<span class="order-chev" aria-hidden="true">&#x203A;</span>' : '') +
      '</span>' +
      '<span class="order-items">' + summary + '</span>';
    if (!interactive) return '<div class="order"><div class="order-toggle">' + main + '</div></div>';
    return '<div class="order' + (open ? ' open' : '') + '" data-id="' + o.id + '">' +
      '<button class="order-toggle" aria-expanded="' + (open ? 'true' : 'false') + '">' + main + '</button>' +
      (open ? orderDetailsHtml(o) : '') +
    '</div>';
  }

  function orderDetailsHtml(o) {
    var lines     = o.items || [];
    var tax       = o.total_cents != null ? o.total_cents - itemsSubtotal(o) : 0;
    var canRefund = o.status === 'complete' || o.status === 'dispensing';
    return '<div class="order-details">' +
      (lines.length
        ? '<ul class="order-lines">' + lines.map(function(it) {
            return '<li><span>' + it.quantity + '&times; ' + escapeAttr(it.item_name) + '</span>' +
              '<span class="num">' + money(it.quantity * it.unit_price_cents) + '</span></li>';
          }).join('') +
          (tax > 0 ? '<li class="tax"><span>Tax</span><span class="num">' + money(tax) + '</span></li>' : '') +
          '</ul>'
        : '') +
      '<dl class="kv">' +
        '<dt>Order</dt><dd class="mono">' + o.id + '</dd>' +
        '<dt>Payment</dt><dd class="mono">' + (o.square_payment_id ? escapeAttr(o.square_payment_id) : '&#x2014;') + '</dd>' +
        '<dt>Placed</dt><dd>' + fmtTime(o.created_at, true) + '</dd>' +
        (o.door_opened_at ? '<dt>Door opened</dt><dd>' + fmtTime(o.door_opened_at, true) + '</dd>' : '') +
        '<dt>Updated</dt><dd>' + fmtTime(o.updated_at, true) + '</dd>' +
      '</dl>' +
      '<div class="timeline-head">History</div>' +
      orderHistoryHtml(orderHistory[o.id]) +
      '<div class="order-actions">' +
        (canRefund ? '<button class="sm-btn danger refund-btn">Refund</button>' : '') +
        '<button class="sm-btn delete-btn">Delete</button>' +
      '</div>' +
    '</div>';
  }

  function orderHistoryHtml(rows) {
    if (!rows) return '<p class="empty">Loading&#x2026;</p>';
    if (!rows.length) return '<p class="empty">Nothing recorded &#x2014; this order is older than the history log.</p>';
    return '<ul class="timeline">' + rows.map(function(r) {
      return '<li>' +
        '<span class="event-dot" style="background:' + activityColor(r) + '"></span>' +
        '<span class="num">' + fmtClock(r.created_at) + '</span>' +
        '<span>' + activityLabel(r) + '</span>' +
      '</li>';
    }).join('') + '</ul>';
  }

  function findOrder(id) {
    for (var i = 0; i < orderList.length; i++) if (orderList[i].id === id) return orderList[i];
    return null;
  }

  document.getElementById('orderFilters').addEventListener('click', function(e) {
    var chip = e.target.closest('.chip');
    if (!chip) return;
    orderFilter = chip.getAttribute('data-status');
    this.querySelectorAll('.chip').forEach(function(c) {
      c.classList.toggle('active', c === chip);
      c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
    });
    orderList  = [];
    ordersMore = false;
    document.getElementById('ordersList').innerHTML = '<p class="empty">Loading&#x2026;</p>';
    document.getElementById('loadMoreBtn').hidden = true;
    refreshOrders();
  });

  document.getElementById('loadMoreBtn').addEventListener('click', function() {
    var btn  = this;
    var last = orderList[orderList.length - 1];
    if (!last) return;
    var req = ++orderReq;
    btn.disabled = true;
    api('GET', ordersQuery(ORDER_PAGE, last.created_at)).then(function(rows) {
      if (req !== orderReq) return;
      orderList  = orderList.concat(rows);
      ordersMore = rows.length === ORDER_PAGE;
      renderOrders();
    }).catch(function(err) {
      alert(err.message);
    }).finally(function() {
      btn.disabled = false;
    });
  });

  document.getElementById('ordersList').addEventListener('click', function(e) {
    var card = e.target.closest('.order');
    if (!card) return;
    var id = card.getAttribute('data-id');
    var o  = findOrder(id);
    if (!o) return;
    if (e.target.closest('.order-toggle')) {
      if (openOrders[id]) {
        delete openOrders[id];
      } else {
        openOrders[id] = true;
        loadOrderHistory(id);
      }
      renderOrders();
      return;
    }
    var refundBtn = e.target.closest('.refund-btn');
    if (refundBtn) {
      if (!confirm('Refund ' + money(orderTotal(o)) + ' for order ' + id.slice(0, 8) + '?')) return;
      refundBtn.disabled = true;
      api('POST', '/admin/refund/' + id).then(function() {
        o.status = 'refunded';
        renderOrders();
        refreshOrders();
      }).catch(function(err) {
        alert('Refund failed: ' + err.message);
        refundBtn.disabled = false;
      });
      return;
    }
    var deleteBtn = e.target.closest('.delete-btn');
    if (deleteBtn) {
      if (!confirm('Delete order ' + id.slice(0, 8) + '? This cannot be undone.')) return;
      deleteBtn.disabled = true;
      api('DELETE', '/admin/orders/' + id).then(function() {
        orderList = orderList.filter(function(x) { return x.id !== id; });
        delete openOrders[id];
        delete orderHistory[id];
        renderOrders();
      }).catch(function(err) {
        alert('Delete failed: ' + err.message);
        deleteBtn.disabled = false;
      });
    }
  });

  document.getElementById('clearOrdersBtn').addEventListener('click', function() {
    if (!confirm('Delete ALL orders? This cannot be undone.')) return;
    var btn = this;
    var msg = document.getElementById('clearOrdersMsg');
    btn.disabled = true;
    api('DELETE', '/admin/orders').then(function(d) {
      orderList    = [];
      openOrders   = {};
      orderHistory = {};
      latestOrders = [];
      renderOrders();
      renderLatestOrders();
      flashMsg(msg, 'msg ok', 'Deleted ' + d.count + (d.count === 1 ? ' order.' : ' orders.'), 4000);
    }).catch(function(err) {
      flashMsg(msg, 'msg err', err.message, 5000);
    }).finally(function() {
      btn.disabled = false;
    });
  });

  // ── Items & categories ──────────────────────────────────────────────────────

  var catalog       = [];    // every item, from /admin/items
  var catalogLoaded = false;
  var editingItems  = {};    // id -> { origStock, draft } while its edit form is open
  var stockChanges  = {};    // id -> { delta: taps not sent yet, sent: in flight, timer }
  var flashItemId   = null;  // row to highlight after jumping in from Home

  // Cached so the item rows can fill their category dropdowns without
  // refetching; reloaded whenever a category changes.
  var categories = [];

  function findItem(id) {
    for (var i = 0; i < catalog.length; i++) if (catalog[i].id === id) return catalog[i];
    return null;
  }

  function findCategory(id) {
    for (var i = 0; i < categories.length; i++) if (categories[i].id === id) return categories[i];
    return null;
  }

  function categoryOptions(selectedId) {
    return '<option value="">No category</option>' + categories.map(function(c) {
      return '<option value="' + c.id + '"' + (c.id === selectedId ? ' selected' : '') + '>' + escapeAttr(c.name) + '</option>';
    }).join('');
  }

  function refreshItems(force) {
    api('GET', '/admin/items').then(function(list) {
      catalog       = list;
      catalogLoaded = true;
      renderRestock();
      renderItems(force);
    }).catch(function() {});
  }

  // Includes +/- taps that haven't been confirmed by the server yet.
  function shownStock(it) {
    var c = stockChanges[it.id];
    return it.stock + (c ? c.delta + c.sent : 0);
  }

  // Re-rendering replaces every input, so open edit forms carry their unsaved
  // values across, and it waits while someone is typing (the periodic refresh
  // used to wipe edits in progress). force: after an action on the list itself.
  function renderItems(force) {
    var el = document.getElementById('itemsList');
    var a  = document.activeElement;
    if (!catalogLoaded) return;
    if (!force && a && el.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) return;
    Object.keys(editingItems).forEach(function(id) {
      if (!findItem(id)) { delete editingItems[id]; return; }
      var row  = el.querySelector('.item-row[data-id="' + id + '"]');
      var name = row && row.querySelector('.item-name-input');
      if (!name) return;
      editingItems[id].draft = {
        name:        name.value,
        category_id: row.querySelector('.item-category-select').value,
        price:       row.querySelector('.item-price-input').value,
        stock:       row.querySelector('.item-stock-input').value,
      };
    });
    if (!catalog.length) {
      el.innerHTML = '<p class="empty">No items yet.</p>';
      return;
    }
    el.innerHTML = groupItems(catalog).map(function(g) {
      return '<div class="item-group">' +
        (g.name ? '<h3 class="item-group-heading">' + escapeAttr(g.name) + '</h3>' : '') +
        g.items.map(itemRowHtml).join('') +
      '</div>';
    }).join('');
  }

  // Same grouping as the buy page: categories in their set order, then
  // uncategorized items last. No heading at all when nothing is categorized.
  function groupItems(list) {
    var byId   = {};
    var groups = categories.map(function(c) { return byId[c.id] = { name: c.name, items: [] }; });
    var none   = { name: 'No category', items: [] };
    list.forEach(function(it) { (byId[it.category_id] || none).items.push(it); });
    var nonEmpty = groups.concat([none]).filter(function(g) { return g.items.length > 0; });
    if (nonEmpty.length === 1 && nonEmpty[0] === none) none.name = null;
    return nonEmpty;
  }

  function itemRowHtml(it) {
    var editing = editingItems[it.id];
    var stock   = shownStock(it);
    var cls     = 'item-row' + (it.active ? '' : ' item-inactive') + (it.id === flashItemId ? ' flash' : '');
    var badge   = !it.active ? '<span class="item-badge">Inactive</span>'
                : stock <= 0 ? '<span class="item-badge oos">Out of stock</span>' : '';
    var controls = '';
    if (!editing) {
      controls = (it.active
        ? '<div class="stepper">' +
            '<button class="step-btn" data-step="-1" aria-label="One fewer"' + (stock <= 0 ? ' disabled' : '') + '>&minus;</button>' +
            '<span class="step-val">' + stock + '</span>' +
            '<button class="step-btn" data-step="1" aria-label="One more">+</button>' +
          '</div>'
        : '') +
        '<button class="sm-btn item-edit-btn">' + (it.active ? 'Edit' : 'Manage') + '</button>';
    }
    return '<div class="' + cls + '" data-id="' + it.id + '">' +
      '<div class="item-head">' +
        '<div class="item-info">' +
          '<div class="item-name">' + escapeAttr(it.name) + '</div>' +
          '<div class="item-price">' + money(it.price_cents) + badge + '</div>' +
        '</div>' +
        controls +
      '</div>' +
      (editing ? itemEditHtml(it, editing.draft) : '') +
    '</div>';
  }

  function itemEditHtml(it, draft) {
    if (!it.active) {
      return '<div class="item-edit">' +
        '<p class="hint">Hidden from the buy page. Restore it to sell it again.</p>' +
        '<div class="item-actions">' +
          '<button class="sm-btn good item-restore-btn">Restore</button>' +
          '<button class="sm-btn item-cancel-btn">Close</button>' +
          '<button class="sm-btn danger item-purge-btn push">Delete permanently</button>' +
        '</div>' +
      '</div>';
    }
    var d = draft || {
      name:        it.name,
      category_id: it.category_id,
      price:       (it.price_cents / 100).toFixed(2),
      stock:       String(shownStock(it)),
    };
    return '<div class="item-edit">' +
      '<label class="mini-label">Name<input class="item-name-input" value="' + escapeAttr(d.name) + '"></label>' +
      '<label class="mini-label">Category<select class="item-category-select">' + categoryOptions(d.category_id) + '</select></label>' +
      '<div class="two-col">' +
        '<label class="mini-label">Price ($)<input class="item-price-input" type="number" step="0.01" min="0.01" inputmode="decimal" value="' + escapeAttr(d.price) + '"></label>' +
        '<label class="mini-label">Stock count<input class="item-stock-input" type="number" step="1" min="0" inputmode="numeric" value="' + escapeAttr(d.stock) + '"></label>' +
      '</div>' +
      '<div class="item-actions">' +
        '<button class="sm-btn primary item-save-btn">Save</button>' +
        '<button class="sm-btn item-cancel-btn">Cancel</button>' +
        '<button class="sm-btn danger item-del-btn push">Delete</button>' +
      '</div>' +
    '</div>';
  }

  // +/- taps add up locally and go out as one relative change after a short
  // pause, so a burst of taps is one request and a sale in the meantime
  // isn't overwritten.
  function stepStock(row, it, step) {
    var next = shownStock(it) + step;
    if (next < 0) return;
    var c = stockChanges[it.id] || (stockChanges[it.id] = { delta: 0, sent: 0, timer: null });
    c.delta += step;
    row.querySelector('.step-val').textContent = next;
    row.querySelector('.step-btn[data-step="-1"]').disabled = next <= 0;
    clearTimeout(c.timer);
    c.timer = setTimeout(function() { sendStock(it.id); }, 600);
  }

  function sendStock(id) {
    var c     = stockChanges[id];
    var delta = c.delta;
    c.delta = 0;
    c.timer = null;
    if (!delta) { settleStock(id); return; }
    c.sent += delta;
    api('POST', '/admin/items/' + id + '/stock', { delta: delta }).then(function(item) {
      catalog = catalog.map(function(it) { return it.id === id ? item : it; });
    }).catch(function(err) {
      alert('Stock update failed: ' + err.message);
    }).finally(function() {
      c.sent -= delta;
      settleStock(id);
    });
  }

  function settleStock(id) {
    var c = stockChanges[id];
    if (c && !c.delta && !c.sent) delete stockChanges[id];
    renderRestock();
    renderItems();
  }

  document.getElementById('itemsList').addEventListener('click', function(e) {
    var btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    var row = btn.closest('.item-row');
    var id  = row.getAttribute('data-id');
    var it  = findItem(id);
    if (!it) return;

    if (btn.classList.contains('step-btn')) {
      stepStock(row, it, parseInt(btn.getAttribute('data-step'), 10));
      return;
    }
    if (btn.classList.contains('item-edit-btn')) {
      editingItems[id] = { origStock: shownStock(it), draft: null };
      renderItems(true);
      return;
    }
    if (btn.classList.contains('item-cancel-btn')) {
      delete editingItems[id];
      renderItems(true);
      return;
    }

    var req;
    if (btn.classList.contains('item-save-btn')) {
      var name  = row.querySelector('.item-name-input').value.trim();
      var price = parseFloat(row.querySelector('.item-price-input').value);
      var stock = parseInt(row.querySelector('.item-stock-input').value, 10);
      if (!name)         { alert('Name cannot be empty.'); return; }
      if (!(price > 0))  { alert('Enter a valid price.'); return; }
      if (!(stock >= 0)) { alert('Enter a valid stock amount.'); return; }
      var body = { name: name, price_cents: Math.round(price * 100), category_id: row.querySelector('.item-category-select').value || null };
      // Only send stock when it was actually recounted, so a sale since the
      // form opened isn't overwritten by the count it opened with.
      if (stock !== editingItems[id].origStock) body.stock = stock;
      req = api('PATCH', '/admin/items/' + id, body);
    } else if (btn.classList.contains('item-del-btn')) {
      if (!confirm('Delete "' + it.name + '"?')) return;
      req = api('DELETE', '/admin/items/' + id);
    } else if (btn.classList.contains('item-restore-btn')) {
      req = api('PATCH', '/admin/items/' + id, { active: true });
    } else if (btn.classList.contains('item-purge-btn')) {
      if (!confirm('Permanently delete "' + it.name + '"? This cannot be undone. Past orders will keep showing its name and price, but you will not be able to restore it.')) return;
      req = api('DELETE', '/admin/items/' + id + '?force=true');
    } else {
      return;
    }
    btn.disabled = true;
    req.then(function() {
      delete editingItems[id];
      refreshItems(true);
    }).catch(function(err) {
      alert(err.message);
      btn.disabled = false;
    });
  });

  function renderRestock() {
    var low = catalog.filter(function(it) { return it.active && shownStock(it) <= LOW_STOCK; })
      .sort(function(a, b) { return shownStock(a) - shownStock(b) || a.name.localeCompare(b.name); });
    document.getElementById('restockCard').hidden = !low.length;
    document.getElementById('itemsTabDot').hidden = !low.some(function(it) { return shownStock(it) <= 0; });
    document.getElementById('restockList').innerHTML = low.map(function(it) {
      var n = shownStock(it);
      return '<button class="restock-row" data-id="' + it.id + '">' +
        '<span>' + escapeAttr(it.name) + '</span>' +
        '<span class="restock-left' + (n <= 0 ? ' oos' : '') + '">' + (n <= 0 ? 'Out of stock' : n + ' left') + '</span>' +
      '</button>';
    }).join('');
  }

  document.getElementById('restockList').addEventListener('click', function(e) {
    var btn = e.target.closest('.restock-row');
    if (!btn) return;
    history.pushState(null, '', '#items');
    showTab('items');
    flashItemId = btn.getAttribute('data-id');
    renderItems(true);
    var row = document.querySelector('.item-row[data-id="' + flashItemId + '"]');
    if (row) row.scrollIntoView({ block: 'center' });
    setTimeout(function() { flashItemId = null; }, 1600);
  });

  document.getElementById('addItemBtn').addEventListener('click', function() {
    var name  = document.getElementById('newItemName').value.trim();
    var price = parseFloat(document.getElementById('newItemPrice').value);
    var stock = parseInt(document.getElementById('newItemStock').value, 10);
    var msg   = document.getElementById('addItemMsg');
    if (!name)         { flashMsg(msg, 'msg err', 'Enter an item name.', 4000); return; }
    if (!(price > 0))  { flashMsg(msg, 'msg err', 'Enter a valid price.', 4000); return; }
    if (!(stock >= 0)) { flashMsg(msg, 'msg err', 'Enter a valid stock amount.', 4000); return; }
    var categoryId = document.getElementById('newItemCategory').value || null;
    var btn = document.getElementById('addItemBtn');
    btn.disabled = true;
    // The category picker is left as-is so a run of items in the same
    // category doesn't need it re-picked each time.
    api('POST', '/admin/items', { name: name, price_cents: Math.round(price * 100), stock: stock, category_id: categoryId })
      .then(function() {
        document.getElementById('newItemName').value  = '';
        document.getElementById('newItemPrice').value = '';
        document.getElementById('newItemStock').value = '';
        flashMsg(msg, 'msg ok', 'Item added.', 3000);
        refreshItems();
      })
      .catch(function(err) { flashMsg(msg, 'msg err', err.message, 5000); })
      .finally(function() { btn.disabled = false; });
  });

  // force: after an action on the list itself. Otherwise the rows are left
  // alone while one is mid-rename.
  function refreshCategories(force) {
    api('GET', '/admin/categories').then(function(cats) {
      var el = document.getElementById('categoriesList');
      var renaming = [].some.call(el.querySelectorAll('.cat-name-input'), function(input) {
        var c = findCategory(input.closest('.cat-row').getAttribute('data-id'));
        return input === document.activeElement || (c && input.value !== c.name);
      });
      categories = cats;
      categoriesLoaded = true;
      if (force || !renaming) {
        el.innerHTML = cats.length ? cats.map(function(c, i) {
          return '<div class="cat-row" data-id="' + c.id + '">' +
            '<input class="cat-name-input" value="' + escapeAttr(c.name) + '">' +
            '<button class="sm-btn cat-move-btn" data-dir="up" title="Move up"' + (i === 0 ? ' disabled' : '') + '>&#x2191;</button>' +
            '<button class="sm-btn cat-move-btn" data-dir="down" title="Move down"' + (i === cats.length - 1 ? ' disabled' : '') + '>&#x2193;</button>' +
            '<button class="sm-btn cat-save-btn">Save</button>' +
            '<button class="sm-btn danger cat-del-btn">Delete</button>' +
          '</div>';
        }).join('') : '<p class="empty">No categories yet &#x2014; the buy page shows one plain list.</p>';
      }
      var newItemCategory = document.getElementById('newItemCategory');
      newItemCategory.innerHTML = categoryOptions(newItemCategory.value);
      renderSuggest();
      // A deleted category's items still carry its id in the cache, which
      // groupItems already treats as uncategorized, so no refetch is needed.
      renderItems();
    }).catch(function() {});
  }

  document.getElementById('categoriesList').addEventListener('click', function(e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    var row = btn.closest('.cat-row');
    var id  = row.getAttribute('data-id');
    var req;
    if (btn.classList.contains('cat-save-btn')) {
      var name = row.querySelector('.cat-name-input').value.trim();
      if (!name) { alert('Name cannot be empty.'); return; }
      req = api('PATCH', '/admin/categories/' + id, { name: name });
    } else if (btn.classList.contains('cat-move-btn')) {
      req = api('POST', '/admin/categories/' + id + '/move', { direction: btn.getAttribute('data-dir') });
    } else if (btn.classList.contains('cat-del-btn')) {
      var catName = row.querySelector('.cat-name-input').value;
      if (!confirm('Delete category "' + catName + '"? Its items will not be deleted, just left without a category.')) return;
      req = api('DELETE', '/admin/categories/' + id);
    } else {
      return;
    }
    btn.disabled = true;
    req.then(function() { refreshCategories(true); })
      .catch(function(err) { alert(err.message); btn.disabled = false; });
  });

  document.getElementById('addCategoryBtn').addEventListener('click', function() {
    var input = document.getElementById('newCategoryName');
    var name  = input.value.trim();
    var msg   = document.getElementById('addCategoryMsg');
    if (!name) { flashMsg(msg, 'msg err', 'Enter a category name.', 4000); return; }
    var btn = document.getElementById('addCategoryBtn');
    btn.disabled = true;
    api('POST', '/admin/categories', { name: name })
      .then(function() {
        input.value = '';
        flashMsg(msg, 'msg ok', 'Category added.', 3000);
        refreshCategories(true);
      })
      .catch(function(err) { flashMsg(msg, 'msg err', err.message, 5000); })
      .finally(function() { btn.disabled = false; });
  });

  // ── Forgot something? ───────────────────────────────────────────────────────
  // Which sections the buy page's step after Pay shows: "Often bought
  // together", and "Popular …" for any category. A store setting, drawn from
  // the category cache, so a new category shows up here as soon as it's added.
  // The chips wait for both: drawn before the categories had loaded, they'd
  // show no category picked, and a tap would save over the real picks.
  var suggestSettings  = null;    // { together, categories, holdout } as shown, once loaded
  var savedSuggest     = null;    // as the server last confirmed it
  var savingSuggest    = false;
  var suggestQueued    = false;   // tapped again while a save was under way
  var suggestSaves     = 0;       // saves started, to spot a read from before one
  var suggestChanged   = {};      // parts tapped since the last save started: sections, holdout
  var categoriesLoaded = false;
  var suggestChips     = document.getElementById('suggestChips');
  var suggestMsg       = document.getElementById('suggestMsg');

  function suggestingCategory(c) {
    return suggestSettings.categories.indexOf(c.id) !== -1;
  }

  function renderSuggest() {
    if (!suggestSettings || !categoriesLoaded) return;
    var chips = [{ key: 'together', label: 'Customers also bought', on: suggestSettings.together }]
      .concat(categories.map(function(c) {
        return { key: c.id, label: 'Popular ' + c.name, on: suggestingCategory(c) };
      }));
    suggestChips.innerHTML = chips.map(function(c) {
      return '<button class="chip' + (c.on ? ' active' : '') + '" data-key="' + escapeAttr(c.key) + '" aria-pressed="' + c.on + '">' +
        escapeAttr(c.label) + '</button>';
    }).join('');
    var holdoutOn = suggestSettings.holdout === true;
    document.getElementById('holdoutChips').innerHTML =
      '<button class="chip' + (holdoutOn ? ' active' : '') + '" aria-pressed="' + holdoutOn + '">' +
        (holdoutOn ? 'On' : 'Off') + '</button>';
    var anyOn = suggestSettings.together || categories.some(suggestingCategory);
    document.getElementById('suggestNote').textContent =
      !anyOn ? 'All off: Pay goes straight to payment.'
      : !categories.length ? 'Add categories such as Drinks or Desserts above to suggest their best sellers too.'
      : '';
  }

  // Taken as a settings read starts and handed to showSavedSuggest with its
  // answer, which is used only if no save started meanwhile: a read the
  // server answered before a save can arrive after it, and would undo a tap.
  function suggestReadStamp() {
    return savingSuggest ? -1 : suggestSaves;
  }

  // The settings as saved, shown unless a change made here is still saving.
  function showSavedSuggest(saved, stamp) {
    if (stamp !== suggestSaves) return;
    savedSuggest = saved;
    if (savingSuggest || suggestQueued) return;
    suggestSettings = saved;
    renderSuggest();
  }

  // Picks up a change made on another device when the Items tab refreshes.
  function refreshSuggest() {
    var stamp = suggestReadStamp();
    api('GET', '/admin/settings').then(function(d) { showSavedSuggest(d.settings.suggestions, stamp); }).catch(function() {});
  }

  // Taps made while a save is under way go in one more save once it's done,
  // rather than being lost. Only the parts tapped are sent (the sections, or
  // the holdout test), so the other stays as saved, even if another device
  // changed it since this page last refreshed.
  function saveSuggest() {
    if (savingSuggest) { suggestQueued = true; return; }
    savingSuggest = true;
    suggestQueued = false;
    suggestSaves++;
    var change = {};
    if (suggestChanged.sections) {
      change.together   = suggestSettings.together;
      change.categories = suggestSettings.categories;
    }
    if (suggestChanged.holdout) change.holdout = suggestSettings.holdout === true;
    suggestChanged = {};
    api('PATCH', '/admin/settings', { suggestions: change }).then(function(d) {
      savedSuggest = d.settings.suggestions;
      if (!suggestQueued) suggestSettings = savedSuggest;
    }).catch(function(err) {
      suggestSettings = savedSuggest;
      suggestQueued   = false;
      suggestChanged  = {};
      flashMsg(suggestMsg, 'msg err', err.message, 5000);
    }).finally(function() {
      savingSuggest = false;
      if (suggestQueued) saveSuggest();
      else renderSuggest();
    });
  }

  suggestChips.addEventListener('click', function(e) {
    var chip = e.target.closest('.chip');
    if (!chip || !suggestSettings || !categoriesLoaded) return;
    var key = chip.getAttribute('data-key');
    // Deleted categories' ids are dropped on the way.
    var next = {
      together:   suggestSettings.together,
      categories: suggestSettings.categories.filter(function(id) { return findCategory(id); }),
      holdout:    suggestSettings.holdout === true,
    };
    if (key === 'together') next.together = !next.together;
    else if (next.categories.indexOf(key) === -1) next.categories.push(key);
    else next.categories = next.categories.filter(function(id) { return id !== key; });
    suggestSettings = next;
    suggestChanged.sections = true;
    renderSuggest();
    saveSuggest();
  });

  document.getElementById('holdoutChips').addEventListener('click', function(e) {
    if (!e.target.closest('.chip') || !suggestSettings || !categoriesLoaded) return;
    suggestSettings = {
      together:   suggestSettings.together,
      categories: suggestSettings.categories.filter(function(id) { return findCategory(id); }),
      holdout:    suggestSettings.holdout !== true,
    };
    suggestChanged.holdout = true;
    renderSuggest();
    saveSuggest();
  });

  // ── Device ──────────────────────────────────────────────────────────────────

  // Wording and colour for activity log rows, shared by this tab's list and
  // each order's History. Admin actions get their own colour so it's easy to
  // spot who opened the fridge.
  var ACTIVITY_RED   = ['refund_failed', 'unlock_failed', 'checkout_failed', 'auth_failed', 'ota_failed', 'offline', 'unlock_timeout',
                        'webhook_mode_mismatch', 'mqtt_update_failed', 'broker_move_failed', 'unlock_while_offline'];
  var ACTIVITY_AMBER = ['late_payment', 'out_of_stock', 'refund_issued', 'started', 'ota_start', 'rebooting', 'wifi_updating', 'wifi_reset',
                        'test_mode_off', 'firmware_downloaded_other'];
  var ACTIVITY_GREEN = ['paid', 'complete', 'unlocked', 'online', 'ota_complete'];

  function activityColor(r) {
    if (ACTIVITY_RED.indexOf(r.event) !== -1)   return '#c00';
    if (r.source === 'admin')                   return '#1a5cbf';
    if (ACTIVITY_AMBER.indexOf(r.event) !== -1) return '#b45309';
    if (ACTIVITY_GREEN.indexOf(r.event) !== -1) return '#1a7a1a';
    return '#888';
  }

  function activityLabel(r) {
    var d = r.detail || {};
    var text;
    switch (r.event) {
      case 'checkout_started':
        text = d.sandbox ? 'Test checkout started &#x2014; sent to Square&#x2019;s sandbox' : 'Checkout started &#x2014; sent to Square';
        // Saw the buy page's "Forgot something?" step before paying.
        if (d.suggested) {
          text += d.suggested.length
            ? '. Added ' + d.suggested.map(function(l) {
                return escapeAttr(l.item_name) + (l.quantity > 1 ? ' &#xd7;' + l.quantity : '');
              }).join(', ') + ' from &ldquo;Forgot something?&rdquo;'
            : '. Added nothing from &ldquo;Forgot something?&rdquo;';
        }
        if (d.held) text += '. Skipped &ldquo;Forgot something?&rdquo; for the holdout test';
        break;
      case 'checkout_cancelled': text = d.test_mode_ended ? 'Test mode ended &#x2014; open test checkout cancelled' : 'Customer went back to edit their cart &#x2014; checkout cancelled'; break;
      case 'checkout_expired':   text = 'Checkout expired unpaid &#x2014; fridge was never unlocked'; break;
      case 'checkout_failed':    text = 'Couldn&#x2019;t create the Square checkout: ' + escapeAttr(d.error); break;
      case 'paid':               text = 'Paid ' + money(d.amount_cents); break;
      case 'late_payment':       text = 'Paid ' + money(d.amount_cents) + ' after the checkout had ended &#x2014; refunding'; break;
      case 'out_of_stock':       text = 'Sold out before payment completed &#x2014; refunding'; break;
      case 'unlock_sent':        text = 'Unlock sent to fridge'; break;
      case 'unlock_failed':      text = 'Couldn&#x2019;t send unlock: ' + escapeAttr(d.error); break;
      case 'complete':           text = d.door_close_missed ? 'Completed (door close never received)' : 'Completed'; break;
      case 'refund_issued':      text = 'Refunded ' + money(d.amount_cents) + (d.sandbox ? ' in the sandbox' : '') + ' &#x2014; ' + escapeAttr(d.reason); break;
      case 'refund_failed':      text = 'Refund of ' + money(d.amount_cents) + ' FAILED: ' + escapeAttr(d.error); break;
      case 'unlocked':           text = 'Fridge unlocked'; break;
      case 'door_open':          text = 'Door opened'; break;
      case 'door_closed':        text = 'Door closed'; break;
      case 'locked':
      case 'relocked':           text = 'Fridge locked'; break;
      case 'unlock_timeout':     text = 'Door not opened within 60s &#x2014; relocked'; break;
      case 'already_unlocked':   text = 'Fridge was already unlocked'; break;
      case 'auth_failed':        text = 'Fridge rejected a command (failed signature or time check)'; break;
      case 'online':             text = 'Fridge online'; break;
      case 'offline':            text = 'Fridge offline'; break;
      case 'ota_start':          text = 'Firmware update started'; break;
      case 'ota_failed':         text = 'Firmware update failed'; break;
      case 'ota_complete':       text = 'Firmware update complete'; break;
      case 'rebooting':          text = 'Fridge rebooting'; break;
      case 'wifi_updating':      text = 'Fridge switching WiFi network'; break;
      case 'wifi_reset':         text = 'Fridge WiFi erased &#x2014; in setup mode'; break;
      case 'mqtt_updating':      text = 'Fridge restarting onto the new MQTT broker'; break;
      case 'mqtt_trial':         text = 'Fridge reached the new MQTT broker &#x2014; confirming'; break;
      case 'mqtt_updated':       text = 'Fridge kept the new MQTT broker'; break;
      case 'mqtt_update_failed': text = 'Fridge couldn&#x2019;t use the new MQTT broker (' + escapeAttr(d.reason || 'no reason given') + ') &#x2014; back on the old one'; break;
      case 'broker_moved':       text = 'Server and fridge moved to ' + escapeAttr(d.host); break;
      case 'broker_move_failed': text = 'Move to ' + escapeAttr(d.host) + ' failed: ' + escapeAttr(d.error); break;
      case 'started':            text = 'Server restarted'; break;
      case 'admin_unlock':       text = 'Admin unlocked the fridge'; break;
      case 'admin_lock':         text = 'Admin locked the fridge'; break;
      case 'admin_reboot':       text = 'Admin rebooted the fridge'; break;
      case 'admin_wifi_update':  text = 'Admin changed WiFi to &#x201C;' + escapeAttr(d.ssid) + '&#x201D;'; break;
      case 'admin_wifi_reset':   text = 'Admin reset the fridge&#x2019;s WiFi'; break;
      case 'admin_ota':          text = 'Admin started a firmware update' + (d.version ? ' to v' + escapeAttr(d.version) : ''); break;
      case 'firmware_uploaded':  text = 'Admin uploaded firmware ' + (d.version ? 'v' + escapeAttr(d.version) : 'of unknown version'); break;
      case 'firmware_downloaded': text = 'Fridge downloaded the firmware' + (d.version ? ' (v' + escapeAttr(d.version) + ')' : ''); break;
      case 'firmware_downloaded_other': text = 'Firmware link used by something other than the fridge (' + escapeAttr(d.agent || 'unknown') + ')'; break;
      case 'admin_broker_move':  text = 'Admin started moving to MQTT broker ' + escapeAttr(d.host); break;
      case 'order_deleted':      text = 'Admin deleted the order'; break;
      case 'orders_cleared':     text = 'Admin deleted all orders (' + d.count + ')'; break;
      case 'test_orders_cleared': text = 'Admin deleted test orders (' + d.count + ')'; break;
      case 'test_mode_on':       text = 'Admin turned on test mode (Square sandbox)'; break;
      case 'sales_paused':       text = 'Admin paused sales' + (d.note ? ' &#x2014; &#x201C;' + escapeAttr(d.note) + '&#x201D;' : ''); break;
      case 'pause_note_changed': text = 'Admin changed the pause note' + (d.note ? ' to &#x201C;' + escapeAttr(d.note) + '&#x201D;' : ' (removed it)'); break;
      case 'sales_resumed':      text = 'Admin resumed sales'; break;
      case 'unlock_while_offline': text = 'Paid while the fridge was offline &#x2014; the unlock may not have reached it'; break;
      case 'test_mode_off':      text = d.expired ? 'Test mode switched itself off' : 'Admin turned off test mode'; break;
      case 'webhook_mode_mismatch': text = (d.sandbox ? 'Sandbox' : 'Live') + ' payment came in for a ' + (d.sandbox ? 'live' : 'test') + ' order &#x2014; ignored'; break;
      default:                   text = escapeAttr(r.event).replace(/_/g, ' ');
    }
    if (d.admin_unlock) text += ' (admin unlock)';
    return text;
  }

  function refreshEvents() {
    api('GET', '/admin/events').then(function(rows) {
      var el = document.getElementById('eventLog');
      if (!rows.length) {
        el.innerHTML = '<p class="empty">No events yet.</p>';
        return;
      }
      el.innerHTML = '<ul class="event-list">' +
        rows.map(function(r) {
          return '<li class="event-item">' +
            '<span class="event-dot" style="background:' + activityColor(r) + '"></span>' +
            '<span class="event-name">' + activityLabel(r) +
              '<span class="event-meta">' + fmtTime(r.created_at, true) +
                (r.order_id ? ' &#xB7; order ' + r.order_id.slice(0, 8) : '') +
              '</span>' +
            '</span>' +
            '</li>';
        }).join('') + '</ul>';
    }).catch(function() {});
  }

  // Reboot, WiFi changes and OTA all restart the device. The server refuses
  // those (409) while a customer order is in progress, so ask first and then
  // resend with force. Cancelling rejects with an empty message so the
  // button shows nothing. On success, check status soon so the header shows
  // Offline without waiting for the next poll.
  function withRestartCheck(path, body) {
    return api('POST', path, body).catch(function(err) {
      var busy = err.data && err.data.order_in_progress;
      if (!busy) throw err;
      if (!confirm('A customer order is in progress (' + busy.id.slice(0, 8) + ', ' + busy.status + '). Restarting now could stop them opening the door. Restart anyway?')) {
        throw new Error('');
      }
      var forced = {};
      Object.keys(body || {}).forEach(function(k) { forced[k] = body[k]; });
      forced.force = true;
      return api('POST', path, forced);
    }).then(function(data) {
      setTimeout(refreshStatus, 2000);
      return data;
    });
  }

  function doAction(path, btnId, msgId, label, restarts) {
    var btn = document.getElementById(btnId);
    var msg = document.getElementById(msgId);
    btn.disabled = true;
    flashMsg(msg, 'msg', '', 0);
    (restarts ? withRestartCheck(path) : api('POST', path)).then(function() {
      flashMsg(msg, 'msg ok', label + ' sent.', 4000);
    }).catch(function(e) {
      flashMsg(msg, 'msg err', e.message, 5000);
    }).finally(function() {
      btn.disabled = false;
    });
  }

  document.getElementById('unlockBtn').addEventListener('click', function() {
    doAction('/admin/unlock', 'unlockBtn', 'controlMsg', 'Unlock');
  });
  document.getElementById('lockBtn').addEventListener('click', function() {
    doAction('/admin/lock', 'lockBtn', 'controlMsg', 'Lock');
  });
  document.getElementById('rebootBtn').addEventListener('click', function() {
    if (!confirm('Reboot the fridge controller?')) return;
    doAction('/admin/reboot', 'rebootBtn', 'rebootMsg', 'Reboot', true);
  });

  var otaUrlInput = document.getElementById('otaUrl');
  var otaBtn      = document.getElementById('otaBtn');
  var otaMsg      = document.getElementById('otaMsg');

  // The field used to be refilled with the last URL pushed, which left an
  // old firmware link sitting there. Drop what earlier versions stored.
  try { localStorage.removeItem('lastOtaUrl'); } catch (e) {}

  // ── Uploaded firmware file ──
  var fwFile    = document.getElementById('fwFile');
  var fwChoose  = document.getElementById('fwChooseBtn');
  var fwMsg     = document.getElementById('fwMsg');
  var fwCurrent = null;       // the upload the server holds, or null
  var fridgeVersion = null;   // what the fridge last reported running

  function hhmm(iso) {
    var opts = { hour: 'numeric', minute: '2-digit' };
    if (storeTz) opts.timeZone = storeTz;
    return new Date(iso).toLocaleTimeString('en-US', opts);
  }

  function renderFirmware(fw) {
    fwCurrent = fw || null;
    document.getElementById('fwInfo').hidden = !fwCurrent;
    fwChoose.textContent = fwCurrent ? 'Choose a different file' : 'Choose firmware file';
    if (!fwCurrent) return;
    var v = fwCurrent.version ? 'v' + fwCurrent.version : 'Version unknown (older than 1.1.0)';
    var same = fwCurrent.version && fwCurrent.version === fridgeVersion;
    document.getElementById('fwVersion').innerHTML = escapeAttr(v) + ' &#xB7; ' + (fwCurrent.size / 1048576).toFixed(2) + ' MB' +
      (same ? '<br><span class="warn">The fridge already runs this version.</span>' : '');
    document.getElementById('fwLink').textContent = 'Works until ' + hhmm(fwCurrent.expires_at) +
      (fwCurrent.downloads ? ' \u00B7 downloaded ' + fwCurrent.downloads + (fwCurrent.downloads === 1 ? ' time' : ' times') : '');
  }

  function refreshFirmware() {
    api('GET', '/admin/firmware').then(function(d) { renderFirmware(d.firmware); }).catch(function() {});
  }
  document.querySelector('[aria-controls="otaPanel"]').addEventListener('click', refreshFirmware);

  fwChoose.addEventListener('click', function() { fwFile.click(); });
  fwFile.addEventListener('change', function() {
    var file = fwFile.files && fwFile.files[0];
    fwFile.value = '';   // so choosing the same file again still uploads it
    if (!file) return;
    fwChoose.disabled = true;
    flashMsg(fwMsg, 'msg', 'Uploading ' + file.name + '\u2026', 0);
    fetch('/admin/firmware', {
      method:  'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body:    file,
    }).then(function(r) {
      if (r.status === 401) { doLogout(); throw new Error('Wrong password.'); }
      return r.json().catch(function() { return { error: 'Upload failed (HTTP ' + r.status + ').' }; }).then(function(d) {
        if (!r.ok) throw new Error(d.error || 'Upload failed.');
        renderFirmware(d.firmware);
        flashMsg(fwMsg, 'msg', '', 0);
      });
    }).catch(function(e) {
      flashMsg(fwMsg, 'msg err', e.message, 8000);
    }).finally(function() {
      fwChoose.disabled = false;
    });
  });

  otaBtn.addEventListener('click', function() {
    // A link typed under "Use a link instead" wins; otherwise the upload.
    var typed = otaUrlInput.value.trim();
    var url = typed || (fwCurrent && fwCurrent.url);
    if (!url) { flashMsg(otaMsg, 'msg err', 'Choose a firmware file first.', 4000); return; }
    var version = !typed && fwCurrent && fwCurrent.version;
    otaBtn.disabled = true;
    flashMsg(otaMsg, 'msg', '', 0);
    withRestartCheck('/admin/ota', { url: url }).then(function() {
      // Kept on failure so it can be retried; cleared once it's been sent.
      otaUrlInput.value = '';
      flashMsg(otaMsg, 'msg ok', 'Sent' + (version ? ' v' + version : '') + '. The fridge restarts in a minute or two.', 8000);
    }).catch(function(e) {
      flashMsg(otaMsg, 'msg err', e.message, 5000);
    }).finally(function() {
      otaBtn.disabled = false;
    });
  });

  var wifiSsidInput = document.getElementById('wifiSsid');
  var wifiPassInput = document.getElementById('wifiPass');
  var wifiBtn       = document.getElementById('wifiBtn');
  var wifiMsg       = document.getElementById('wifiMsg');

  wifiBtn.addEventListener('click', function() {
    var ssid = wifiSsidInput.value.trim();
    var pass = wifiPassInput.value;
    if (!ssid || !pass) {
      flashMsg(wifiMsg, 'msg err', 'Enter both network name and password.', 4000);
      return;
    }
    wifiBtn.disabled = true;
    flashMsg(wifiMsg, 'msg', '', 0);
    withRestartCheck('/admin/wifi', { ssid: ssid, password: pass }).then(function() {
      flashMsg(wifiMsg, 'msg ok', 'Sent — device will reconnect shortly.', 5000);
      wifiPassInput.value = '';
    }).catch(function(e) {
      flashMsg(wifiMsg, 'msg err', e.message, 5000);
    }).finally(function() {
      wifiBtn.disabled = false;
    });
  });

  var wifiResetBtn = document.getElementById('wifiResetBtn');
  var wifiResetMsg = document.getElementById('wifiResetMsg');

  wifiResetBtn.addEventListener('click', function() {
    if (!confirm('This will erase WiFi credentials and reboot into setup AP mode. The fridge will be offline until reconfigured. Are you sure?')) return;
    if (!confirm('Second confirmation: fridge goes offline now. Proceed?')) return;
    wifiResetBtn.disabled = true;
    flashMsg(wifiResetMsg, 'msg', '', 0);
    withRestartCheck('/admin/wifi-reset').then(function() {
      flashMsg(wifiResetMsg, 'msg ok', 'Done — device is rebooting into setup mode.', 5000);
    }).catch(function(e) {
      flashMsg(wifiResetMsg, 'msg err', e.message, 5000);
    }).finally(function() {
      wifiResetBtn.disabled = false;
    });
  });

  // ── MQTT broker ─────────────────────────────────────────────────────────────

  var brokerTimer  = null;
  var BROKER_STEPS = {
    testing:    'Testing the logins&#x2026;',
    waiting:    'Fridge is restarting onto HOST&#x2026;',
    confirming: 'Fridge reached HOST &#x2014; confirming&#x2026;',
  };

  // While a move is under way, checks every 3s instead of waiting for the
  // Device tab's 10s poll.
  function refreshBroker() {
    api('GET', '/admin/broker').then(function(b) {
      document.getElementById('brokerInUse').textContent = b.host
        ? b.host + ':' + b.port + (b.source === 'env' ? ' (from Railway settings)' : '')
        : '—';
      var el = document.getElementById('brokerMove');
      var m  = b.move;
      var step = m && BROKER_STEPS[m.state];
      if (!m) {
        el.className = 'msg'; el.innerHTML = '';
      } else if (step) {
        el.className = 'msg'; el.innerHTML = step.replace('HOST', escapeAttr(m.host));
      } else if (m.state === 'done') {
        el.className = 'msg ok'; el.innerHTML = 'Moved to ' + escapeAttr(m.host) + ' ' + timeAgo(m.finished_at) + '.';
      } else {
        el.className = 'msg err'; el.innerHTML = 'Move to ' + escapeAttr(m.host) + ' failed: ' + escapeAttr(m.error);
      }
      document.getElementById('brokerBtn').disabled = !!step;
      document.getElementById('infoBroker').textContent = step ? 'Moving to ' + m.host + '\u2026' : (b.host || '\u2014');
      clearTimeout(brokerTimer);
      if (step && activeTab === 'device') brokerTimer = setTimeout(refreshBroker, 3000);
    }).catch(function() {});
  }

  document.getElementById('brokerBtn').addEventListener('click', function() {
    var btn = this;
    var msg = document.getElementById('brokerMsg');
    function field(id) { return document.getElementById(id).value.trim(); }
    var body = {
      host:             field('brokerHost'),
      port:             Number(field('brokerPort')),
      backend_username: field('brokerServerUser'),
      backend_password: document.getElementById('brokerServerPass').value,
      fridge_username:  field('brokerFridgeUser'),
      fridge_password:  document.getElementById('brokerFridgePass').value,
    };
    if (!body.host || !body.port || !body.backend_username || !body.backend_password ||
        !body.fridge_username || !body.fridge_password) {
      flashMsg(msg, 'msg err', 'Fill in every field.', 4000);
      return;
    }
    if (!confirm('Move the fridge and the server to ' + body.host + '? The fridge restarts and is offline for about a minute.')) return;
    btn.disabled = true;
    flashMsg(msg, 'msg', 'Testing the logins…', 0);
    withRestartCheck('/admin/broker', body).then(function() {
      document.getElementById('brokerServerPass').value = '';
      document.getElementById('brokerFridgePass').value = '';
      flashMsg(msg, 'msg ok', 'Both logins work. The fridge is restarting onto the new broker.', 6000);
      refreshBroker();
    }).catch(function(e) {
      flashMsg(msg, 'msg err', e.message, 10000);
      btn.disabled = false;
      refreshBroker();
    });
  });

  // ── Settings ────────────────────────────────────────────────────────────────

  var tzSelect    = document.getElementById('tzSelect');
  var tzNow       = document.getElementById('tzNow');
  var settingsBtn = document.getElementById('settingsBtn');
  var settingsMsg = document.getElementById('settingsMsg');

  // The saved store time zone. Order dates use it so they line up with what
  // the sales stats call "Today".
  var storeTz = null;

  // Shows the current time in the selected zone, so a wrong pick is obvious
  // before saving.
  function showStoreTime() {
    if (!tzSelect.value) return;
    tzNow.textContent = 'Time there now: ' + new Date().toLocaleTimeString('en-US', {
      timeZone: tzSelect.value, hour: 'numeric', minute: '2-digit',
    });
  }

  function loadSettings() {
    var suggestStamp = suggestReadStamp();
    api('GET', '/admin/settings').then(function(d) {
      tzSelect.innerHTML = '';
      d.timezones.forEach(function(tz) {
        var opt = document.createElement('option');
        opt.value = tz.id;
        opt.textContent = tz.label;
        tzSelect.appendChild(opt);
      });
      tzSelect.value = d.settings.timezone;
      storeTz = d.settings.timezone;
      showStoreTime();
      renderOrders();
      renderLatestOrders();
      if (!savingDays) { closedDays = d.settings.closed_days; renderOpenDays(); }
      if (!savingDates) { closedDates = d.settings.closed_dates; renderClosedDates(); }
      showSavedSuggest(d.settings.suggestions, suggestStamp);
      renderWeatherPlace(d.settings.weather_location);
    }).catch(function() {});
  }

  tzSelect.addEventListener('change', showStoreTime);

  settingsBtn.addEventListener('click', function() {
    settingsBtn.disabled = true;
    flashMsg(settingsMsg, 'msg', '', 0);
    api('PATCH', '/admin/settings', { timezone: tzSelect.value }).then(function() {
      storeTz = tzSelect.value;
      flashMsg(settingsMsg, 'msg ok', 'Saved.', 4000);
      refreshStats();
      renderOrders();
      renderLatestOrders();
    }).catch(function(e) {
      flashMsg(settingsMsg, 'msg err', e.message, 5000);
    }).finally(function() {
      settingsBtn.disabled = false;
    });
  });

  // ── Helpers ─────────────────────────────────────────────────────────────────

  function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  function money(cents) {
    return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }

  function timeAgo(iso) {
    var s = Math.floor((Date.now() - new Date(iso)) / 1000);
    if (s < 60)    return s + 's ago';
    if (s < 3600)  return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function fmtTime(iso, withSeconds) {
    var opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    if (withSeconds) opts.second = '2-digit';
    if (storeTz) opts.timeZone = storeTz;
    return new Date(iso).toLocaleString('en-US', opts);
  }

  // Time of day only, for a single order's History.
  function fmtClock(iso) {
    var opts = { hour: 'numeric', minute: '2-digit', second: '2-digit' };
    if (storeTz) opts.timeZone = storeTz;
    return new Date(iso).toLocaleTimeString('en-US', opts);
  }

  // Relative while recent, a real date once "3d ago" stops being useful.
  function orderTime(iso) {
    return Date.now() - new Date(iso) < 86400000 ? timeAgo(iso) : fmtTime(iso);
  }

  function flashMsg(el, cls, text, ms) {
    if (el._clearTimer) { clearTimeout(el._clearTimer); el._clearTimer = null; }
    el.className = cls;
    el.textContent = text;
    if (ms) {
      el._clearTimer = setTimeout(function() {
        el.textContent = '';
        el.className = 'msg';
      }, ms);
    }
  }

  if (token) { showDashboard(); } else { loginEl.style.display = 'flex'; }
</script>

</body>
</html>`);
});

// ── API endpoints ─────────────────────────────────────────────────────────────

router.get('/events', requireAdmin, async (req, res) => {
  try {
    res.json(await getRecentActivity(100));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/status', requireAdmin, (req, res) => {
  const device_id = DEVICE_ID();
  const lastSeen  = getDeviceLastSeen(device_id);
  res.json({
    device_id,
    online:   isDeviceOnline(device_id),
    lastSeen: lastSeen ? lastSeen.toISOString() : null,
    wifi:     getDeviceWifiInfo(device_id),
    test: {
      on:                 isTestOn(device_id),
      until:              getDevice(device_id)?.test_until ?? null,
      minutes:            TEST_MODE_MINUTES,
      sandbox_configured: sandboxConfigured(),
      webhook_url:        sandboxWebhookUrl(),
    },
    pause: (() => {
      const p = getPause(device_id);
      return { on: !!p, since: p?.since ?? null, note: p?.note ?? null };
    })(),
  });
});

// Pause sales: the buy page shows a "back shortly" page (with the note, if
// any) and checkout refuses, until resumed. Admin unlock still works, for
// restocking, and orders already being paid still go through. { on: true }
// while paused just changes the note.
router.post('/pause', requireAdmin, async (req, res) => {
  const on   = req.body?.on === true;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (note.length > PAUSE_NOTE_MAX) return res.status(400).json({ error: `Keep the note under ${PAUSE_NOTE_MAX} characters` });
  const device_id = DEVICE_ID();
  try {
    const wasPaused = !!getPause(device_id);
    const device = await setPaused(device_id, on, note);
    if (!device) return res.status(404).json({ error: `No fridge called "${device_id}"` });
    if (on || wasPaused) {
      await logActivity({
        device_id, source: 'admin',
        event: !on ? 'sales_resumed' : wasPaused ? 'pause_note_changed' : 'sales_paused',
        detail: on && device.pause_note ? { note: device.pause_note } : null,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Test mode: the fridge's checkouts go to Square's sandbox for
// TEST_MODE_MINUTES, then it switches itself off (index.js). { on: true }
// again while it's on starts the time over. Turning it off cancels any test
// checkout still open, so it doesn't hold the fridge for real customers.
router.post('/test-mode', requireAdmin, async (req, res) => {
  const on = req.body?.on === true;
  const device_id = DEVICE_ID();
  if (on && !sandboxConfigured()) {
    return res.status(400).json({
      error: 'Square sandbox isn\u2019t set up. Add SQUARE_SANDBOX_ACCESS_TOKEN, SQUARE_SANDBOX_LOCATION_ID and SQUARE_SANDBOX_WEBHOOK_SIGNATURE_KEY in Railway.',
    });
  }
  try {
    const device = await setTestMode(device_id, on);
    if (!device) return res.status(404).json({ error: `No fridge called "${device_id}"` });
    await logActivity({ device_id, source: 'admin', event: on ? 'test_mode_on' : 'test_mode_off' });
    if (!on) await cancelPendingTestOrders(device_id);
    res.json({ ok: true, until: device.test_until });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Restarting the device (reboot, WiFi change, OTA) mid-purchase could stop a
// customer opening the door they just paid for. Unless the admin has
// confirmed (force: true), answer 409 naming the order instead. Returns true
// when it has responded.
async function refuseIfOrderInProgress(req, res, device_id) {
  if (req.body?.force === true) return false;
  const order = (await getActiveOrderForDevice(device_id)) || (await getInProgressOrderForDevice(device_id));
  if (!order) return false;
  res.status(409).json({
    error: 'A customer order is in progress',
    order_in_progress: { id: order.id, status: order.status },
  });
  return true;
}

router.post('/wifi', requireAdmin, async (req, res) => {
  const { ssid, password } = req.body;
  if (!ssid || !password) return res.status(400).json({ error: 'ssid and password required' });
  if (ssid.includes('"') || password.includes('"'))
    return res.status(400).json({ error: 'Credentials may not contain double-quote characters' });
  const device_id = DEVICE_ID();
  if (!isDeviceOnline(device_id)) return res.status(503).json({ error: 'Device is offline' });
  try {
    if (await refuseIfOrderInProgress(req, res, device_id)) return;
    publishWifiUpdate(device_id, ssid, password);
    await logActivity({ device_id, source: 'admin', event: 'admin_wifi_update', detail: { ssid } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/wifi-reset', requireAdmin, async (req, res) => {
  const device_id = DEVICE_ID();
  if (!isDeviceOnline(device_id)) return res.status(503).json({ error: 'Device is offline' });
  try {
    if (await refuseIfOrderInProgress(req, res, device_id)) return;
    publishWifiReset(device_id);
    await logActivity({ device_id, source: 'admin', event: 'admin_wifi_reset' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/broker', requireAdmin, (req, res) => {
  res.json(getBrokerStatus());
});

// Lengths keep the signed mqtt_update inside the fridge's 512-byte MQTT buffer.
const BROKER_HOST = /^[a-z0-9.-]{1,100}$/;

function versionAtLeast(version, min) {
  const a = String(version).split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}
// Printable ASCII except " and \, so the signed command reads the same on
// the fridge as on the server.
const BROKER_LOGIN = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;

// Moves the fridge and the server to another MQTT broker; see "Broker move"
// in mqttClient.js. Answers once both logins work and the fridge has been
// told; GET /broker follows the rest.
router.post('/broker', requireAdmin, async (req, res) => {
  const b    = req.body || {};
  const host = String(b.host || '').trim().toLowerCase();
  const port = Number(b.port);
  if (!BROKER_HOST.test(host)) {
    return res.status(400).json({ error: 'Enter just the broker\'s host name, e.g. xxxx.emqxsl.com' });
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ error: 'Port must be a number from 1 to 65535' });
  }
  const logins = [
    ['Server username', b.backend_username, 63], ['Server password', b.backend_password, 100],
    ['Fridge username', b.fridge_username,  63], ['Fridge password', b.fridge_password,  100],
  ];
  for (const [name, value, max] of logins) {
    if (typeof value !== 'string' || !BROKER_LOGIN.test(value) || value.length > max) {
      return res.status(400).json({
        error: `${name}: up to ${max} letters, numbers or symbols, not " or \\`,
      });
    }
  }
  const device_id = DEVICE_ID();
  if (!isDeviceOnline(device_id)) return res.status(503).json({ error: 'Device is offline' });
  // Older firmware ignores mqtt_update, and the move would wait out its
  // timeout. The version is only known once the fridge has booted since the
  // server started, so an unknown one is let through.
  const version = getDeviceWifiInfo(device_id)?.version;
  if (version && !versionAtLeast(version, '1.1.0')) {
    return res.status(400).json({ error: `The fridge runs firmware ${version}; moving brokers needs 1.1.0 or newer` });
  }
  try {
    if (await refuseIfOrderInProgress(req, res, device_id)) return;
    await logActivity({ device_id, source: 'admin', event: 'admin_broker_move', detail: { host, port } });
    res.json(await startBrokerMove({
      device_id, host, port,
      backend: { username: b.backend_username, password: b.backend_password },
      fridge:  { username: b.fridge_username,  password: b.fridge_password },
    }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/stats', requireAdmin, async (req, res) => {
  try {
    const { timezone } = await getSettings();
    const stats = await getOrderStats(timezone);
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The longest custom range, in days: long enough for years of history, short
// enough that the day-by-day comparison stays quick.
const MAX_INSIGHTS_DAYS = 5 * 366;

// 'YYYY-MM-DD' that's a real date.
function isDay(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

// The Insights range from the query, as { from, to, today } in the store's
// time zone (see getInsights), or { error }.
//   ?range=7 | 30 | all (default 30): days back from today.
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD: those days, both included. to defaults
//   to today and stops there.
function insightsRange(query, timezone) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  const back  = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  if (query.from === undefined && query.to === undefined) {
    if (query.range === 'all') return { from: null, to: today, today };
    return { from: back(query.range === '7' ? 6 : 29), to: today, today };
  }
  const from = query.from;
  let to = query.to === undefined ? today : query.to;
  if (!isDay(from) || !isDay(to)) return { error: 'from and to must be dates, YYYY-MM-DD' };
  if (to > today) to = today;
  if (from > to) return { error: 'The range has to start on or before ' + (to === today ? 'today' : 'its end') };
  if ((Date.parse(to) - Date.parse(from)) / 86400000 >= MAX_INSIGHTS_DAYS) return { error: 'Pick a range of 5 years or less' };
  return { from, to, today };
}

router.get('/insights', requireAdmin, async (req, res) => {
  try {
    const settings = await getSettings();
    const range    = insightsRange(req.query, settings.timezone);
    if (range.error) return res.status(400).json({ error: range.error });
    const closed   = closures(settings);
    const [insights, weather, suggestions] = await Promise.all([
      getInsights(settings.timezone, range, closed),
      getWeatherInsights(settings.weather_location, settings.timezone, closed),
      getSuggestionInsights(settings.timezone, range, null, settings.holdout_since),
    ]);
    // enabled: whether the step is on now (any section ticked). holdout_on:
    // whether the holdout test is, and holdout_since the store-local day it
    // was last turned on (null if never).
    const enabled = settings.suggestions.together || settings.suggestions.categories.length > 0;
    const holdoutSince = settings.holdout_since
      ? new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone }).format(new Date(settings.holdout_since))
      : null;
    res.json({
      ...insights, weather,
      suggestions: { ...suggestions, enabled, holdout_on: settings.suggestions.holdout, holdout_since: holdoutSince },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sets where the fridge is for weather, from { zip } or { lat, lon }. Looked
// up with the National Weather Service before saving, so a spot it doesn't
// cover is refused.
router.put('/weather/location', requireAdmin, async (req, res) => {
  const { zip, lat, lon } = req.body || {};
  if (zip !== undefined ? typeof zip !== 'string' || !/^\d{5}$/.test(zip)
      : typeof lat !== 'number' || typeof lon !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    return res.status(400).json({ error: 'Send a 5-digit zip, or lat and lon as numbers' });
  try {
    res.json({ location: await setLocation(zip !== undefined ? { zip } : { lat, lon }) });
  } catch (err) {
    res.status(err.badInput ? 400 : 502).json({ error: err.message });
  }
});

// ── Settings ──────────────────────────────────────────────────────────────────

router.get('/settings', requireAdmin, async (req, res) => {
  try {
    res.json({ settings: await getSettings(), timezones: US_TIMEZONES });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// closed_dates is the whole list of closed date ranges, [{ from, to }],
// replacing the saved one. suggestions changes the "Forgot something?"
// step's { together, categories, holdout }: together and categories as a
// pair, holdout on its own or with them (see mergeSuggestions). Turning
// holdout on the first time starts the test (holdout_since); turning it off
// and on again carries on the same one.
router.patch('/settings', requireAdmin, async (req, res) => {
  const { timezone, closed_days } = req.body || {};
  let closedDates = req.body && req.body.closed_dates;
  let suggestions = req.body && req.body.suggestions;
  if (timezone === undefined && closed_days === undefined && closedDates === undefined && suggestions === undefined)
    return res.status(400).json({ error: 'No valid fields to update' });
  if (timezone !== undefined && !US_TIMEZONES.some((tz) => tz.id === timezone)) return res.status(400).json({ error: 'Unsupported time zone' });
  if (closed_days !== undefined) {
    if (!Array.isArray(closed_days) || !closed_days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7))
      return res.status(400).json({ error: 'closed_days must be weekday numbers from 1 (Monday) to 7 (Sunday)' });
    if (new Set(closed_days).size === 7) return res.status(400).json({ error: 'At least one day has to stay open' });
  }
  if (closedDates !== undefined) {
    try { closedDates = normalizeClosedDates(closedDates); } catch (err) { return res.status(400).json({ error: err.message }); }
  }
  let current = null;
  if (suggestions !== undefined) {
    try { current = await getSettings(); } catch (err) { return res.status(500).json({ error: err.message }); }
    try { suggestions = mergeSuggestions(current.suggestions, suggestions); } catch (err) { return res.status(400).json({ error: err.message }); }
  }
  try {
    if (timezone !== undefined) await setSetting('timezone', timezone);
    if (closed_days !== undefined) await setSetting('closed_days', [...new Set(closed_days)].sort().join(','));
    if (closedDates !== undefined) await setSetting('closed_dates', JSON.stringify(closedDates));
    if (suggestions !== undefined) {
      if (suggestions.holdout && !current.holdout_since) await setSetting('holdout_since', new Date().toISOString());
      await setSetting('suggestions', JSON.stringify(suggestions));
    }
    res.json({ settings: await getSettings() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Items ─────────────────────────────────────────────────────────────────────

router.get('/items', requireAdmin, async (req, res) => {
  try {
    res.json(await getAllItems());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Empty/null means "no category". Returns undefined for an unknown id.
async function resolveCategoryId(value) {
  if (value === null || value === '') return null;
  const category = await getCategory(value);
  return category ? category.id : undefined;
}

router.post('/items', requireAdmin, async (req, res) => {
  const name  = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const price = parseInt(req.body.price_cents, 10);
  const stock = parseInt(req.body.stock, 10);
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'price_cents must be a positive integer' });
  if (!Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: 'stock must be a non-negative integer' });
  try {
    const category_id = await resolveCategoryId(req.body.category_id ?? null);
    if (category_id === undefined) return res.status(400).json({ error: 'Unknown category' });
    const item = await createItem({ name, price_cents: price, stock, category_id });
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/items/:id', requireAdmin, async (req, res) => {
  const updates = {};
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'name cannot be empty' });
    updates.name = name;
  }
  if (req.body.price_cents !== undefined) {
    const price = parseInt(req.body.price_cents, 10);
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'price_cents must be a positive integer' });
    updates.price_cents = price;
  }
  if (req.body.stock !== undefined) {
    const stock = parseInt(req.body.stock, 10);
    if (!Number.isInteger(stock) || stock < 0) return res.status(400).json({ error: 'stock must be a non-negative integer' });
    updates.stock = stock;
  }
  if (req.body.active !== undefined) updates.active = !!req.body.active;
  try {
    if (req.body.category_id !== undefined) {
      const category_id = await resolveCategoryId(req.body.category_id);
      if (category_id === undefined) return res.status(400).json({ error: 'Unknown category' });
      updates.category_id = category_id;
    }
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields to update' });
    res.json(await updateItem(req.params.id, updates));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// Body: { delta } — relative restock from the admin +/- stepper. See
// adjustStock for why this isn't just a PATCH of the absolute count.
router.post('/items/:id/stock', requireAdmin, async (req, res) => {
  const delta = req.body.delta;
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100) {
    return res.status(400).json({ error: 'delta must be a non-zero integer between -100 and 100' });
  }
  try {
    const item = await adjustStock(req.params.id, delta);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hard-deletes items with no order history; otherwise deactivates so past
// orders that reference this item keep their name/price intact (order_items
// already snapshots item_name/unit_price_cents itself, so this is really
// just to keep the Items list from silently losing a row admin might want
// to restore). ?force=true skips that safety check and always hard-deletes
// — safe to do at any time since order_items has no foreign key back to
// items and never looks the live row up again after checkout.
router.delete('/items/:id', requireAdmin, async (req, res) => {
  try {
    const item = await getItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const force = req.query.force === 'true';
    if (!force && await itemHasOrders(item.id)) {
      await updateItem(item.id, { active: false });
      return res.json({ ok: true, deactivated: true });
    }
    await deleteItem(item.id);
    res.json({ ok: true, deactivated: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Categories ────────────────────────────────────────────────────────────────

const DUPLICATE_KEY = '23505';

router.get('/categories', requireAdmin, async (req, res) => {
  try {
    res.json(await getCategories());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/categories', requireAdmin, async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    res.json(await createCategory(name));
  } catch (err) {
    if (err.code === DUPLICATE_KEY) return res.status(400).json({ error: 'A category with that name already exists' });
    res.status(500).json({ error: err.message });
  }
});

router.patch('/categories/:id', requireAdmin, async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name cannot be empty' });
  try {
    if (!await getCategory(req.params.id)) return res.status(404).json({ error: 'Category not found' });
    res.json(await renameCategory(req.params.id, name));
  } catch (err) {
    if (err.code === DUPLICATE_KEY) return res.status(400).json({ error: 'A category with that name already exists' });
    res.status(500).json({ error: err.message });
  }
});

// Body: { direction: 'up' | 'down' } — earlier categories show first on the buy page.
router.post('/categories/:id/move', requireAdmin, async (req, res) => {
  const { direction } = req.body || {};
  if (direction !== 'up' && direction !== 'down') return res.status(400).json({ error: 'direction must be "up" or "down"' });
  try {
    if (!await getCategory(req.params.id)) return res.status(404).json({ error: 'Category not found' });
    await moveCategory(req.params.id, direction);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/categories/:id', requireAdmin, async (req, res) => {
  try {
    if (!await getCategory(req.params.id)) return res.status(404).json({ error: 'Category not found' });
    await deleteCategory(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const ORDER_STATUSES = ['pending', 'paid', 'dispensing', 'complete', 'refunded', 'timed_out', 'cancelled'];

// Query: ?limit (max 50), ?before=<created_at ISO> to page back,
// ?status=a,b to filter. Unknown statuses are ignored.
router.get('/orders', requireAdmin, async (req, res) => {
  const limit    = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const before   = req.query.before && !isNaN(Date.parse(req.query.before)) ? req.query.before : undefined;
  const statuses = String(req.query.status || '').split(',').filter((s) => ORDER_STATUSES.includes(s));
  try {
    res.json(await getRecentOrders({ limit, before, statuses }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/unlock', requireAdmin, async (req, res) => {
  const device_id = DEVICE_ID();
  if (!isDeviceOnline(device_id)) return res.status(503).json({ error: 'Device is offline' });
  try {
    publishAdminUnlock(device_id);
    await logActivity({ device_id, source: 'admin', event: 'admin_unlock' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/lock', requireAdmin, async (req, res) => {
  const device_id = DEVICE_ID();
  try {
    publishLock(device_id);
    await logActivity({ device_id, source: 'admin', event: 'admin_lock' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/reboot', requireAdmin, async (req, res) => {
  const device_id = DEVICE_ID();
  if (!isDeviceOnline(device_id)) return res.status(503).json({ error: 'Device is offline' });
  try {
    if (await refuseIfOrderInProgress(req, res, device_id)) return;
    publishReboot(device_id);
    await logActivity({ device_id, source: 'admin', event: 'admin_reboot' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/orders/:order_id/activity', requireAdmin, async (req, res) => {
  try {
    res.json(await getOrderActivity(req.params.order_id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The order's activity rows are kept, so its history is still there to look
// up after it's gone from the Orders list.
router.delete('/orders/:order_id', requireAdmin, async (req, res) => {
  try {
    await deleteOrder(req.params.order_id);
    await logActivity({ order_id: req.params.order_id, source: 'admin', event: 'order_deleted' });
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// ?sandbox=true deletes only test orders.
router.delete('/orders', requireAdmin, async (req, res) => {
  const testOnly = req.query.sandbox === 'true';
  try {
    const count = testOnly ? await deleteTestOrders() : await deleteAllOrders();
    await logActivity({ source: 'admin', event: testOnly ? 'test_orders_cleared' : 'orders_cleared', detail: { count } });
    res.json({ ok: true, count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/refund/:order_id', requireAdmin, async (req, res) => {
  const { order_id } = req.params;
  try {
    const order = await getOrder(order_id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!order.square_payment_id) return res.status(400).json({ error: 'No payment to refund' });
    if (order.status === 'refunded' || order.status === 'timed_out') {
      return res.status(400).json({ error: 'Already refunded' });
    }
    // total_cents is the amount Square actually charged (includes tax);
    // fall back to the pre-tax item sum only for orders that predate that
    // column being populated.
    const amount_cents = order.total_cents ?? order.items.reduce((sum, it) => sum + it.quantity * it.unit_price_cents, 0);
    await createRefund({
      payment_id: order.square_payment_id, order_id, device_id: order.device_id, amount_cents,
      reason: 'Refunded by store', sandbox: order.sandbox,
    });
    await updateOrder(order_id, { status: 'refunded' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Firmware files ──────────────────────────────────────────────────────────
// Uploaded here and served to the fridge from a private link that expires
// (see firmwareStore.js), instead of from a public URL: firmware files hold
// the fridge's secrets.

function firmwareJson(fw, req) {
  if (!fw) return null;
  const base = (process.env.BASE_URL || `https://${req.get('host')}`).replace(/\/+$/, '');
  return {
    url: base + firmwarePath(fw.token), size: fw.size, version: fw.version, sha256: fw.sha256,
    downloads: fw.downloads, uploaded_at: fw.uploaded_at, expires_at: fw.expires_at,
  };
}

// GET /admin/firmware → { firmware } (null when nothing is uploaded or the link expired)
router.get('/firmware', requireAdmin, async (req, res) => {
  try {
    res.json({ firmware: firmwareJson(await getCurrentFirmware(), req), max_bytes: FIRMWARE_MAX_BYTES, link_minutes: FIRMWARE_LINK_MINUTES });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/firmware, body: the firmware.bin file (application/octet-stream)
router.post('/firmware', requireAdmin, raw({ type: 'application/octet-stream', limit: '8mb' }), async (req, res) => {
  const { version, error } = inspectFirmware(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const fw = await saveFirmware(req.body, version);
    await logActivity({ device_id: DEVICE_ID(), source: 'admin', event: 'firmware_uploaded', detail: { version, size: fw.size } });
    res.json({ firmware: firmwareJson(fw, req) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/ota', requireAdmin, async (req, res) => {
  const { url } = req.body;
  const device_id = DEVICE_ID();
  if (!url) return res.status(400).json({ error: 'url is required' });
  try {
    // One of our own firmware links: it must still be the current one.
    let detail = { url: redactFirmwareUrl(url) };
    const token = firmwareToken(url);
    if (token) {
      const fw = await getCurrentFirmware();
      if (!fw || fw.token !== token) return res.status(400).json({ error: 'That firmware link has expired. Upload the file again.' });
      detail = { version: fw.version, uploaded: true };
    }
    if (await refuseIfOrderInProgress(req, res, device_id)) return;
    publishOTA(device_id, url);
    await logActivity({ device_id, source: 'admin', event: 'admin_ota', detail });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
