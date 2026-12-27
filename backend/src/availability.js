'use strict';
const { isDeviceOnline, getRestartInfo } = require('./mqttClient');
const { getPause } = require('./deviceStore');

// Why a fridge can't take a new order right now, or null when it can:
//   paused      sales paused from the admin panel (note: shown to customers)
//   updating    installing a firmware update
//   restarting  rebooting, joining a new WiFi network or moving broker
//   setup       its WiFi was reset, and it's waiting to be set up again
//   offline     not connected, for no reason the server knows of
// The buy page shows a "back shortly" page instead of the menu, and checkout
// refuses. Orders already paid for aren't affected.
function unavailability(device_id) {
  const pause = getPause(device_id);
  if (pause) return { reason: 'paused', note: pause.note, since: pause.since };
  if (isDeviceOnline(device_id)) return null;
  const restart = getRestartInfo(device_id);
  return restart ? { reason: restart.reason, since: restart.since } : { reason: 'offline' };
}

// What customers are told, by reason.
const MESSAGES = {
  paused:     'The fridge is paused for maintenance.',
  updating:   'The fridge is installing a software update, which usually takes a few minutes.',
  restarting: 'The fridge is restarting and should be back in about a minute.',
  setup:      'The fridge is being connected to a new network.',
  offline:    'The fridge can\u2019t be reached at the moment.',
};

function unavailableMessage(u) {
  return MESSAGES[u.reason];
}

module.exports = { unavailability, unavailableMessage };
