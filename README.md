# Onigiri Fridge

An ESP32-controlled, WiFi-connected mini fridge for unattended vending. Customers scan a QR code, build a cart from the item catalog, pay via Square, and the fridge unlocks itself over MQTT. A mobile-friendly admin panel handles remote control, WiFi provisioning, firmware updates, and the item catalog.

## How It Works

1. Customer scans a QR code linking to `/buy/:device_id`.
2. The page lists every active catalog item with live stock; out-of-stock items are shown disabled. The customer sets a quantity on any number of different items — a single order can mix several distinct items — then pays via one Square-hosted checkout link for the whole cart. Between Pay and Square, a ["Forgot something?"](#forgot-something-step) step may suggest a few items that go with the cart.
3. Square's webhook (`POST /webhooks/square`) confirms payment, atomically decrements stock for every item in the order (all-or-nothing), and publishes a signed `unlock` command over MQTT.
4. The ESP32 verifies the command's HMAC signature and nonce, releases the lock relay, and reports `unlocked`.
5. The customer opens the door, takes their item(s), and closes it — the fridge relocks automatically ~1.5s after the door is confirmed shut.
6. If the door is never opened within 60s, the device reports `unlock_timeout`; the backend refunds the payment automatically and reverses the stock decrement.
7. The customer's browser (`/thank-you`) shows live status throughout via Server-Sent Events.

Every backend → device command (`unlock`, `lock`, `reboot`, `wifi_update`, `wifi_reset`, `ota`, `mqtt_update`, `mqtt_confirm`) is HMAC-SHA256 signed with a shared device secret, timestamp-checked (±30s, once NTP has synced), and nonce-checked (replay protection) by the firmware before it's executed.

## Hardware

### Components

| Part | Model / spec | Notes |
|------|---------------|-------|
| Microcontroller | ESP32 dev board (HiLetgo, 30-pin) | Powered via USB wall wart |
| Lock | Amazon B0CNPWB8MM, 12V electric drop-bolt | Fail-secure (bolt extends/locks when unpowered). 3 wires: RED (+12V), BLACK (GND), PURPLE (capped — an unused magnetic-induction sensor output, not a trigger) |
| Relay | DIYables 5V relay module, active-LOW | Switches the 12V supply line to the lock directly, rather than shorting a trigger wire to ground |
| Door sensor | MC-31B magnetic reed switch | NC/NO labels are reversed from standard convention — identify wires with a multimeter, don't trust the printed labels |
| Power supply | 12V 2A wall adapter, 5.5×2.1mm barrel jack → screw-terminal adapter | |
| Wire termination | AITRIP ESP32 breakout board + Joinfworld barrier strip (shared ground bus) | Tinned wire ends on the breakout board (its terminals are too small for ferrule collars); ferrules everywhere else (relay, barrel adapter, barrier strip). The lock's own factory leads were too short to reach the enclosure, so they were extended with soldered, heat-shrunk splices instead of a screw-terminal connection |
| Enclosure | Plastic takeout container | Boards raised off the floor on electrical-tape pads; barrel adapter mounted outside the box |
| Mounting | 3M VHB 5952 tape | No drilling into the fridge, fully reversible. Lock is side-mounted with its bolt extending upward into a pad-eye-plate catch on the door — the lock's included magnetic strike plate is set aside, since it interferes with the lock's internal sensor |

### Wiring

**12V side** (PSU → relay → lock):

| From | To | Wire | Termination | Notes |
|---|---|---|---|---|
| Barrel adapter + | Relay COM | 20 AWG | Ferrule (relay) | Barrel adapter mounted outside the enclosure |
| Relay NO | Lock RED | 20 AWG | Ferrule (relay); soldered + heat-shrunk splice (lock extension) | Lock's factory wire was too short and was extended |
| Barrel adapter − | Lock BLACK | 20 AWG | Ferrule (barrel adapter); soldered + heat-shrunk splice (lock extension) | Lock's factory wire was too short and was extended |
| Lock PURPLE | — | — | Capped with heat shrink | Not connected |

The relay switches the 12V supply line itself rather than pulling a trigger wire to ground: relay energized → 12V reaches the lock → bolt retracts → **unlocked**. Relay de-energized → lock unpowered → bolt extends (fail-secure) → **locked**.

**Logic side** (ESP32 ↔ relay ↔ door sensor, via the breakout board and barrier strip):

| From | To | Wire | Termination | Notes |
|---|---|---|---|---|
| ESP32 VIN | Relay DC+ | 22 AWG | Tinned (breakout board), ferrule (relay) | Logic power |
| ESP32 GPIO 26 | Relay IN | 22 AWG | Tinned (breakout board), ferrule (relay) | LOW = relay on = unlocked |
| ESP32 GPIO 27 | MC-31B NC | 20 AWG | Tinned (breakout board), ferrule (sensor) | INPUT_PULLUP, LOW = door closed |
| ESP32 GND | Barrier strip | 22 AWG | Tinned (breakout board), ferrule (barrier strip) | Feeds common ground bus |
| Relay DC− | Barrier strip | 22 AWG | Ferrule both ends | |
| MC-31B COM | Barrier strip | 20 AWG | Ferrule (barrier strip) | Pulled from the 20 AWG color spool — oversized for a signal/ground wire, but fine |

### Pinout

| Component | Pin | Notes |
|-----------|-----|-------|
| Relay (electric lock) | GPIO 26 | Active-LOW relay: GPIO LOW energizes the relay → unlocked; GPIO HIGH → locked |
| Magnetic door sensor (reed switch) | GPIO 27 | INPUT_PULLUP — LOW = closed, HIGH = open |

## Firmware (`src/main.cpp`)

- **WiFi provisioning** — no hardcoded credentials. On first boot (or after a reset) the device starts a `FridgeSetup` WiFiManager captive portal; credentials are saved to NVS (`Preferences`, namespace `"wifi"`) and reused on later boots. Remote re-provisioning: the `wifi_update` command saves new credentials and reboots; `wifi_reset` clears NVS + WiFiManager's own store and reboots into the setup AP. The same reset is available locally via the serial console (`r` key).
- **MQTT topics** — namespaced by the device's `DEVICE_ID` (from `secrets.h`):

  | Topic | Direction | Payload |
  |-------|-----------|---------|
  | `fridge/<id>/cmd` | Subscribe | Signed JSON command |
  | `fridge/<id>/evt` | Publish | `{"evt": "..."}` state/event notifications |
  | `fridge/<id>/status` | Publish (retained, Last Will) | `online` / `offline` |

- **Command authentication** (`onMqttMessage` → `verifyHMAC`) — every incoming command needs a timestamp within 30s of the device's NTP-synced clock, an unseen nonce (8-entry ring buffer), and a valid HMAC-SHA256 signature over the canonical (alphabetically sorted) JSON keys, computed with `DEVICE_SECRET`. Any failure publishes `auth_failed` and drops the command.
- **OTA updates** — the `ota` command triggers a lock-and-flush sequence: the device locks, publishes `ota_start`, cleanly disconnects, downloads and flashes the given URL, then reboots. On failure it reconnects and publishes `ota_failed`.
- **Heartbeat** — `online` published (retained) every 30s; MQTT's Last Will publishes `offline` on an ungraceful disconnect.
- **Serial debug console** (115200 baud) — `u` triggers a manual unlock, `r` clears WiFi credentials and reboots into setup mode, `m` forgets the saved MQTT broker and reboots onto the one in `secrets.h` (reflashing alone keeps NVS, so the saved broker would stay). Logs are prefixed by subsystem: `[LOCK]`, `[WIFI]`, `[MQTT]`, `[DOOR]`, `[CMD]`, `[AUTH]`, `[OTA]`, `[SNTP]`.
- **MQTT broker, changeable from the admin panel** — the broker's host, port and login live in NVS (namespace `"mqtt"`); `secrets.h` is only the default until one is saved. Device → MQTT broker → *Move to another broker* tests the new logins from the server, then sends a signed `mqtt_update`. The fridge saves the settings as a candidate, reboots onto them once (`mqtt_trial`), and keeps them only when the server answers `mqtt_confirm` through the new broker within 2 minutes (`mqtt_updated`). If it can't connect within 90s, isn't confirmed, or reboots for any other reason first, it boots back onto the previous settings and reports `mqtt_update_failed` with the reason. The server listens on both brokers during the move and saves the new one in the `settings` table once the fridge has kept it.
- **`src/secrets.h`** (gitignored — copy from `src/secrets_example.h`): `MQTT_HOST`, `MQTT_USER`, `MQTT_PASS` (the default broker), `DEVICE_ID`, `DEVICE_SECRET`.

### Build & Flash

Requires [PlatformIO](https://platformio.org/).

```bash
pio run                  # build
pio run --target upload  # flash to connected ESP32
pio device monitor       # serial monitor (115200 baud)
```

Upload/monitor ports default to `/dev/tty.usbserial-0001` in [platformio.ini](platformio.ini) — override to match your system.

### Over-the-air updates

`secrets.h` is compiled into the firmware, so a `firmware.bin` holds the device secret and the fridge's broker login in plain text. Don't put it anywhere public (GitHub releases of this repo are public). Instead:

1. Bump `FIRMWARE_VERSION` in `src/main.cpp` and run `pio run`.
2. Admin panel → Device → Firmware → **Choose firmware file**, and pick `.pio/build/esp32dev/firmware.bin`. The server checks it's an ESP32 firmware image, reads its version (from the `onigiri-fridge-firmware/<version>` tag that 1.1.0 and later carry), and keeps it in Postgres, replacing any earlier upload.
3. **Push Update**. The fridge downloads the file from `/firmware/<token>.bin`, an unguessable link that stops working an hour after the upload, then flashes it and restarts. Each download is logged in Activity, and one by anything other than the fridge is flagged. The link's token stays out of the logs.

"Use a link instead" still takes any HTTPS URL.

## Backend (`backend/`)

Node.js/Express on Railway. MQTT over TLS (the broker saved by the admin panel's broker move, else the `HIVEMQ_*` env vars, named for the broker this started on), Postgres, Square Payments. Once a broker is saved, the env vars are only the fallback for a database without it. The server logs a warning at startup, and after each move, if they don't match the broker in use. The warning names what differs (host, port, username, or just "different" for the password).

| File | Responsibility |
|------|-----------------|
| `src/index.js` | Express entry point; wires up routes; MQTT device-event handler (order state transitions, stock restore on timeout) |
| `src/db.js` | Shared Postgres connection pool |
| `src/orderStore.js` | Orders + order_items (cart line items) CRUD, stats, Square-event dedup, SSE client registry |
| `src/itemStore.js` | Items catalog + categories CRUD, atomic multi-item stock decrement/restore |
| `src/mqttClient.js` | MQTT broker connection(s) and the admin-panel broker move, HMAC command signing/publishing, device heartbeat + online/offline tracking |
| `src/activityLog.js` | `activity_log` table — permanent history of order steps, payments, refunds, admin actions and fridge events |
| `src/square.js` | Square payment links, order lookup, refunds; live and sandbox credentials |
| `src/settingsStore.js` | Store-wide admin settings (time zone, closed weekdays and dates, weather location, the "Forgot something?" sections and holdout test) |
| `src/suggestionLog.js` | `suggestion_visits` table — each showing of the "Forgot something?" step, the holdout test's group draw, and the step's figures for Insights |
| `src/stats.js` | Significance tests for Insights: a permutation test for the * marks, and an always-valid sequential test for the holdout |
| `src/deviceStore.js` | The registered fridges (`devices` table), each one's test-mode timer and sales pause |
| `src/availability.js` | Whether a fridge can take an order right now, and if not why: sales paused, restarting, updating, WiFi setup or offline |
| `src/firmwareStore.js` | Firmware files uploaded for OTA (`firmware_files` table): checks the image, reads its version, private links that expire after an hour |
| `src/routes/firmware.js` | `GET /firmware/:token.bin` — serves the uploaded firmware to the fridge and logs each download |
| `src/weather.js` | National Weather Service forecast, and each finished day's weather recorded into `weather_days` for Insights |
| `data/zip-centroids.csv.gz` | ZIP code → lat/lon for the weather location, from the Census Bureau's 2024 Gazetteer ZIP Code Tabulation Areas (public domain) |
| `src/routes/buy.js` | `GET /buy/:device_id` — multi-item storefront, or a "back shortly" page while the fridge can't take orders; `GET /buy/:device_id/status` (available, and whether the fridge is connected) for the buy and thank-you pages to poll; `GET /buy/:device_id/stock` (fresh stock before the "Forgot something?" step); `POST /buy/:device_id/suggestions-shown` and `/suggestions-visit` (record a showing of the step; the second also draws the holdout group) |
| `src/routes/checkout.js` | `POST /api/checkout` — creates an order + Square payment link |
| `src/routes/webhook.js` | `POST /webhooks/square` (and `/webhooks/square-sandbox` for test mode) — payment confirmation, stock decrement, triggers unlock |
| `src/routes/thankyou.js` | `GET /thank-you` — post-payment live status page (SSE); says so if the fridge drops off before unlocking |
| `src/routes/orders.js` | `GET /api/orders/:id/status` — SSE stream + poll fallback |
| `src/routes/admin.js` | Admin panel (PWA) + all `/admin/*` management APIs |

### Order lifecycle

`pending → paid → dispensing → complete`, or `→ timed_out` (60s unlock timeout, auto-refunded) / `→ refunded` (manual refund, or an error-path refund).

Every step is also written to the `activity_log` table along with every event the fridge reports and every admin action, so what happened to an order (and who opened the fridge when) can be looked up later from the admin panel instead of the server logs. Its rows have no foreign key to `orders`, so deleting orders keeps their history.

### Items catalog & stock

The product catalog lives in Postgres (`items` table: `name`, `price_cents`, `stock`, `active`), managed from the admin panel's **Items** card — add, edit, deactivate/restore, or delete items. On an empty database the catalog auto-seeds one row from the `ITEM_NAME` / `ITEM_PRICE_CENTS` env vars, so existing deployments keep working with no manual step.

- The `/buy` page lists every active item with live stock and its own quantity stepper — a customer can add several distinct items to one cart — and out-of-stock items are shown disabled rather than hidden, with each stepper capped at remaining stock.
- An order can hold multiple line items (`order_items` table, one row per distinct item). Stock decrements atomically across the whole cart the moment Square confirms payment (not at checkout-link creation): either every line has enough stock or none of it is taken, so two concurrent buyers can't oversell the last unit. If the decrement fails (a stock race, or an unlock command fails to send) the order is refunded automatically instead of unlocking.
- Stock is restored automatically for every line item only when a paid order never dispenses (unlock-publish failure, or the device's `unlock_timeout` event) — never for manual refunds of already-dispensed orders, since the items may already be physically gone.
- Every order snapshots each line item's name/price at purchase time, so later catalog edits or deletions never change historical order display, revenue stats, or refund amounts.
- Deleting an item hard-deletes it if it has no order history, otherwise deactivates it (hidden from the storefront, restorable later) to keep past orders intact.
- Items can optionally belong to a category (`categories` table: `name`, `position`), managed from the admin panel's **Categories** card. The `/buy` page shows one headed section per category in the admin's chosen order, uncategorized items last under "Other", and a sticky row of chips that jump to each section. Categories with no active items are hidden; with no categories at all the page is one plain list. Deleting a category leaves its items on sale, just uncategorized. The cart total and Pay button stay pinned to the bottom of the screen however long the menu is.
- The cart is kept for the browser tab, so backing out of Square lands on the menu with it still there. The thank-you page empties it once a purchase is complete.

### "Forgot something?" step

After Pay, the buy page can show a step before going to Square, with up to 3 suggestions per section:

- **Customers also bought** (in a pale yellow box with a star): items that came up in 2+ completed orders over the last 90 days with something in the cart.
- **Popular *category*** for each category the admin picks (e.g. Drinks, Desserts): that category's best sellers over the last 30 days.

Items already in the cart or sold out are left out, and so is a category the cart already has something from. Before the step opens, the page fetches fresh stock (`GET /buy/:device_id/stock`), falling back to its own figures if that takes over 2.5s. When there's nothing to suggest, Pay goes straight to Square. The step lists the cart at the top ("In your cart: …"), and Back (the step's button or the phone's) returns to the menu.

It's shown once per visit: what's been shown resets at the thank-you page or 30 minutes after the last Pay, so a later purchase gets the full step again. If the customer goes back to the menu and pays again, the step comes back only with items they haven't been shown yet, so nothing is offered twice. Anything that was in the cart when it opened counts as shown too, so an item taken out on purpose isn't suggested back.

The admin picks the sections on the Items tab (the `suggestions` setting, saved as you tap). Nothing picked means no step. Each showing is recorded in `suggestion_visits` under an anonymous random visit id, and the order's History notes what was added from the step. That's what Insights' "Forgot something?" card is built from. Test-mode visits are marked and left out.

#### Holdout test

Extra sales from the step might be things customers would have bought anyway. The holdout test checks: while it's on (Items tab, off by default), a random 1 in 5 customers who'd see the step skip it, and Insights → Sales compares what the two groups spend per visit.

- The server draws the group (`POST /buy/:device_id/suggestions-visit`) the first time the step is about to open in a visit, and records it before the page goes on, so a page can't pick its group. A customer keeps their group for another purchase in the same tab within 30 minutes. Test mode is never in the test.
- The result covers the whole test, whatever the Insights date range. Each customer counts from two hours after they tap Pay. The comparison starts once each group has 30 customers.
- The verdict uses an always-valid p-value (a mixture sequential probability ratio test in `stats.js`), so checking it often doesn't produce false answers. A * means p < 0.05.
- Off pauses the test. On again carries on the same test (`holdout_since` is set only the first time it's turned on).
- It's slow at one fridge's traffic: a big difference (around 20% more spend) shows up in a few months, a modest one (10%) in most of a year, and a small one may never.

### Back shortly page

While the fridge can't take an order, the buy page shows a "back shortly" page instead of the menu, and checkout refuses (503, `unavailable: true`, so an open menu page reloads into it). The page says why, then checks `/buy/:device_id/status` every 10 seconds and reloads itself once that changes:
- **Sales paused** from the admin panel, with the admin's optional note (up to 120 characters).
- **Restarting** (reboot, WiFi change, broker move), **updating** (OTA) or **being set up** (WiFi reset): the fridge announces these before it goes. The server remembers that until the fridge is back. If it takes much longer than it should (5, 10 and 30 minutes), it's treated as plain offline.
- **Offline** for no reason the server knows of.

Orders already paid for still go through. Admin unlock works while paused, for restocking.

An open menu page checks the same status every 15 seconds (and when the phone comes back to it), so a customer still choosing sees the back-shortly page as soon as the fridge goes, and finds their cart again when it's back. A checkout they started and backed out of is cancelled from either page.

If the fridge drops off after the customer has paid, the unlock can't reach it (the broker doesn't keep commands for a disconnected fridge). Nothing happens automatically, since the server can't be sure what the fridge got:
- The thank-you page checks every 5 seconds while it waits for the unlock. If the fridge isn't connected, it replaces the spinner with: the fridge lost its connection, the payment went through, and if it doesn't open, ask the store for a refund (with the first 8 characters of the order ID). If the unlock arrives after all, it switches to "Open the fridge door now!" as usual.
- If the payment came in while the fridge was already offline, the order's activity gets a red "Paid while the fridge was offline" entry, so the store can check and refund it.

### Test mode

The admin panel's Device tab can put a fridge in test mode for 30 minutes, after which it switches itself off. Meanwhile its checkouts go to Square's sandbox, so the whole purchase (pay, unlock, open, close, refund) can be tried with a test card and nothing is charged. The fridge still unlocks, so anyone who scans the QR code while it's on could do the same.

- It needs the `SQUARE_SANDBOX_*` env vars and a webhook subscription under Sandbox in the Square Developer Dashboard, pointing at `/webhooks/square-sandbox` (the Test mode card shows the exact URL). The `SQUARE_*` vars stay the live ones.
- Each order records the mode it was placed in (`orders.sandbox`), so a refund after test mode ends still goes to the sandbox, and a payment from the other mode is logged and ignored.
- A webhook that fails its signature check is logged with the likely reason: the URL Square signs differs (it names both), it came from the other mode's subscription, the sandbox key is a copy of the live one, or the key just doesn't match. Keys are never logged, and spaces or newlines pasted around them are ignored.
- Test orders don't change stock or sell-outs, and are left out of Home stats and Insights. They show in Orders with a test badge and can be deleted together.
- The buy page shows a test-mode banner. If test mode turns on or off after the page loaded, Pay reloads the page instead of starting a checkout in the wrong mode. Ending test mode cancels any test checkout still open.

### Admin panel (`/admin`)

Installable PWA, Bearer-token auth (`ADMIN_SECRET`), persistent login via localStorage. A slim header shows online/offline and last-seen on every screen; a bottom tab bar switches between five tabs (the URL hash tracks the tab, and the app reopens on the last one used). Only the visible tab polls, and polling pauses while the app is in the background.

- **Home** — today's revenue and items sold, a 7-day revenue bar chart (tap/hover a day for its numbers), today's sales per item, all-time totals (all computed from each order's snapshotted price, in the store time zone); Unlock / Lock; a "Needs restock" list of low (≤ 3) and out-of-stock items that jumps to the item; the 5 latest orders
- **Items** — catalog grouped by category; each row has a −/+ stock stepper (taps are batched and sent as a relative change, so a sale in the meantime isn't overwritten) and an Edit form for name / category / price / full recount / delete; inactive items can be restored or deleted permanently. Below it, **Categories** — add, rename, reorder (↑/↓), delete the buy page's sections. Open edit forms survive the periodic refresh. Then **Forgot something?** — chips for the step's sections ("Customers also bought" and a "Popular …" chip per category) and the holdout test's On/Off, saved as you tap (see ["Forgot something?" step](#forgot-something-step)).
- **Orders** — filter by All / Completed / In progress / Refunded / timed out, paged with Load more; each card shows status, the charged total, items and time, and expands to line items, tax, IDs, timestamps, a History timeline (checkout, payment, unlock, door, refund, what was added from the "Forgot something?" step — e.g. whether a timed-out order was ever paid or unlocked), and Refund / Delete
- **Insights** — three views picked by a switch at the top (remembered, one request fills all three). Closed days (closed weekdays and closed dates such as vacations, see Device → Store) never count as days in an average, and sales made on one still count in totals.
  - **Sales**, for the last 7 days, 30 days, all time or a custom From/To range of up to 5 years (the range buttons appear only here; the choice is remembered, and the card names the dates it covers): revenue, orders, items sold, average order, items per order, refund rate (paid orders later refunded, kept separate from checkouts never paid), and revenue and orders per open day, with ▲/▼ changes against the same number of days just before (cut off at the same time of day, per open day; shown once sales go back that far, and the note names those dates); busiest hours and days of the week (weekdays averaged per occurrence, counted from the first sale, closed weekdays left off); top items with share of units sold and the pairs most often bought together. Then the **Forgot something?** card for the range: extra sales from suggested items in paid orders, the share of paid orders that took a suggestion, the share of customers who left at the step without going on to checkout, each section's showings and takes, and the most added items. Below it, the holdout test's results when it has been turned on (see [Holdout test](#holdout-test)).
  - **Stock**, each card on a fixed window: the restock forecast (each active item's sales per open day over the last 14 days and how many days its stock will last, stepping over closed days; plus a line when rain is likely on an open day and rain's effect on sales has a *), and sell-outs over the last 30 days (open days each item ran out — a sale took its last unit — or stayed out all day, and when it usually ran out; recorded in `sellouts` since this was deployed, and setting stock to 0 by hand doesn't count).
  - **Weather**, over every recorded day: the next five days' forecast; the last 7 open days one by one (weather, high, orders); then comparisons that are all made within a weekday, so busy or quiet weekdays don't skew them: orders on rainy days against dry days of the same weekday, once 5 rainy days fall on a weekday with 2+ dry days (rainy = rain or snow seen in 2+ hours between 7 AM and 7 PM); orders by daily high in 10°F bands, each day against the other days on its weekday; and per item, units in rain and on warmer days (the upper half of recorded highs) against dry or cooler days of the same weekday, with the biggest swing called out. Until a location is set it just points to Device → Store. Weather comes from the free National Weather Service API (US only, no key), which only keeps a week of observations, so the backend records each finished day hourly from the nearest airport station (backfilling the past week when the location is set).
  - **\* marks**: a Sales ▲/▼ change or Weather comparison marked * has p < 0.05 (a note says so when one is shown), from a permutation test in `stats.js`: days are shuffled between the two sides only within each weekday, the same way the comparisons are made, and order size is compared per order. The shuffles are seeded, so a * doesn't come and go on refresh, and each test's work is capped.
- **Device**, in three views (a switch at the top, remembered like Insights'):
  - **Fridge**: online status and last seen, then rows for WiFi (network and signal), firmware version and MQTT broker. Tapping a row opens its form: WiFi credential update, firmware update (upload the file, see [Over-the-air updates](#over-the-air-updates), or give a URL), or the broker move (folded under "Move to another broker"). The fridge reports its network and firmware only when it starts up, so after a server restart they read "Not reported yet" until its next restart. Then **Pause sales** (with an optional note for customers; the header shows a PAUSED label while it's on), **Test mode** (setup steps, sandbox webhook URL and "Delete test orders" folded under "Setup & test orders"), and a **Danger zone** (Reboot, WiFi factory reset with double-confirm).
  - **Store**: **Hours** (time zone; open days as Mon–Sun toggles saved as you tap; closed dates for vacations and holidays, as date ranges, with past ones kept so they stay out of the averages), **Weather location** (by ZIP code or the phone's GPS, pasted "lat, lon" works too), and a **Danger zone** with Clear all orders.
  - **Activity**: a color-coded log, the latest 100 rows of `activity_log`, kept across restarts. Admin actions are in blue, and each row is tagged with its order.

Anything that restarts the controller (Reboot, WiFi update or reset, OTA) marks it offline the moment it announces the restart, so the buy page and checkout close until it reconnects instead of taking payments it can't unlock for. Those actions also ask for confirmation if a customer order is in progress (pending, paid or dispensing).

### Environment variables

See [`backend/.env.example`](backend/.env.example) for the full annotated list — server/database/MQTT/Square/admin secrets, the optional `SQUARE_SANDBOX_*` set for test mode, plus `ITEM_NAME` / `ITEM_PRICE_CENTS` (legacy catalog-seed + fallback only), the optional `STORE_NAME`, and the optional `WEATHER_CONTACT` (contact details sent to the National Weather Service in the User-Agent, as they request).

## Repository Structure

```
onigiri-fridge-phase1/
├── src/
│   ├── main.cpp                 # ESP32 firmware
│   ├── secrets.h                # Device credentials (gitignored)
│   └── secrets_example.h        # Template for secrets.h
├── platformio.ini               # Firmware build & upload config
│
├── backend/
│   ├── src/
│   │   ├── index.js             # Express entry + MQTT device-event handler
│   │   ├── db.js                # Shared Postgres pool
│   │   ├── orderStore.js        # Orders: CRUD, stats, event dedup, SSE registry
│   │   ├── itemStore.js         # Items catalog: CRUD, stock decrement/restore
│   │   ├── mqttClient.js        # MQTT connection, HMAC signing, event tracking
│   │   ├── deviceStore.js       # Registered fridges, test mode, pause
│   │   ├── availability.js      # Can the fridge take an order, and why not
│   │   ├── firmwareStore.js     # Uploaded firmware for OTA, private expiring links
│   │   ├── square.js            # Payment links, order lookup, refunds
│   │   ├── activityLog.js       # Permanent history: orders, payments, admin actions, fridge events
│   │   ├── settingsStore.js     # Store-wide admin settings
│   │   ├── weather.js           # NWS forecast + daily weather for Insights
│   │   ├── suggestionLog.js     # "Forgot something?" showings, holdout draw, Insights figures
│   │   ├── stats.js             # Significance tests for Insights and the holdout
│   │   └── routes/
│   │       ├── buy.js           # GET /buy/:device_id — item picker, "Forgot something?" step + checkout, or "back shortly"
│   │       ├── checkout.js      # POST /api/checkout
│   │       ├── webhook.js       # POST /webhooks/square (+ /square-sandbox)
│   │       ├── thankyou.js      # GET /thank-you — live status page
│   │       ├── orders.js        # GET /api/orders/:id/status — SSE
│   │       ├── firmware.js      # GET /firmware/:token.bin — firmware for the fridge's OTA
│   │       └── admin.js         # Admin panel + /admin/* APIs
│   ├── data/
│   │   └── zip-centroids.csv.gz # ZIP code → lat/lon for the weather location
│   ├── package.json
│   ├── railway.toml             # Railway hosting config
│   └── .env.example
│
├── .gitignore
└── README.md
```