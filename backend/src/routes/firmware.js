'use strict';
const { Router } = require('express');
const { takeFirmwareFile } = require('../firmwareStore');
const { logActivity } = require('../activityLog');

const router = Router();

// GET /firmware/:token.bin
// The firmware file the admin uploaded, for the fridge's over-the-air update
// (see firmwareStore.js). No login: the token is the secret, and the link
// expires. Every download is logged, so a download by anything other than
// the fridge shows up in the admin panel's activity.
router.get('/:file', async (req, res) => {
  const m = /^([0-9a-f]{32})\.bin$/.exec(req.params.file);
  if (req.method === 'HEAD') return res.sendStatus(m ? 200 : 404);
  let fw = null;
  try {
    fw = m && await takeFirmwareFile(m[1]);
  } catch (err) {
    console.error('[FIRMWARE] Failed to load firmware file:', err.message);
    return res.sendStatus(500);
  }
  if (!fw) return res.status(404).type('text/plain').send('Not found');

  res.set({
    'Content-Type':   'application/octet-stream',
    'Content-Length': String(fw.size),
    'Cache-Control':  'no-store',
  });
  res.end(fw.data);

  // The fridge's update client identifies itself as "ESP32-http-Update".
  const agent  = String(req.get('user-agent') || '').slice(0, 80);
  const fridge = /^ESP32/i.test(agent);
  console.log(`[FIRMWARE] Firmware ${fw.version || '(no version)'} downloaded by ${fridge ? 'the fridge' : agent || 'an unknown client'}`);
  logActivity({
    source: 'server',
    event:  fridge ? 'firmware_downloaded' : 'firmware_downloaded_other',
    detail: { version: fw.version, ...(fridge ? {} : { agent }) },
  });
});

module.exports = router;
