#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiManager.h>
#include <Preferences.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <HTTPUpdate.h>
#include "mbedtls/md.h"
#include <time.h>
#include "secrets.h"

#define FIRMWARE_VERSION "1.1.0"

// Lets the server recognize an uploaded file as this fridge's firmware and
// read its version (admin panel → Firmware). Printed at boot, which also
// keeps the linker from dropping it.
const char FIRMWARE_TAG[] = "onigiri-fridge-firmware/" FIRMWARE_VERSION;

// ── constants (not secrets) ───────────────────────────────────
const int            MQTT_PORT         = 8883;
const int            RELOCK_DELAY_MS   = 1500;
const unsigned long  UNLOCK_TIMEOUT_MS = 60000;
const unsigned long  HEARTBEAT_MS          = 30000;
const unsigned long  RECONNECT_INTERVAL_MS = 5000;
// ─────────────────────────────────────────────────────────────

// ── MQTT broker settings ──────────────────────────────────────
// Saved in NVS (namespace "mqtt"); secrets.h is the default until the admin
// panel saves others. A signed mqtt_update command stores new settings as a
// candidate and reboots to try them, once. The candidate is kept only if the
// backend confirms through the new broker (mqtt_confirm) in time. If the
// fridge can't connect, isn't confirmed, or reboots first for any reason,
// it goes back to the settings it had and reports mqtt_update_failed.
struct BrokerConfig { char host[128]; uint16_t port; char user[64]; char pass[128]; };
BrokerConfig broker;                       // the settings in use
bool          brokerTrial      = false;    // trying a candidate from mqtt_update
unsigned long trialStartedAt   = 0;        // first connect attempt with the candidate
bool          trialConnected   = false;
unsigned long trialConnectedAt = 0;
char          trialAbandon[48] = "";       // why the trial failed; acted on while locked
char          trialFailReport[48] = "";    // last trial's failure, reported once connected
const unsigned long TRIAL_CONNECT_MS = 90UL * 1000;       // to first connect
const unsigned long TRIAL_CONFIRM_MS = 2UL * 60 * 1000;   // then to mqtt_confirm

const int RELAY_PIN = 26;
const int DOOR_PIN  = 27;

char TOPIC_CMD[64];
char TOPIC_EVT[64];
char TOPIC_STATUS[64];

WiFiClientSecure wifiClient;
PubSubClient mqtt(wifiClient);

enum State { LOCKED, UNLOCKED };
State state = LOCKED;
bool lastDoorClosed          = true;
bool doorOpenedWhileUnlocked = false;
unsigned long lastHeartbeat        = 0;
unsigned long unlockedAt           = 0;
unsigned long lastReconnectAttempt = 0;

// ── OTA ───────────────────────────────────────────────────────
bool otaPending = false;
char otaUrl[256];

// ── Nonce ring buffer ─────────────────────────────────────────
#define NONCE_RING_SIZE 8
static char seenNonces[NONCE_RING_SIZE][37];
static int  nonceCursor = 0;

static bool isNonceSeen(const char* nonce) {
  for (int i = 0; i < NONCE_RING_SIZE; i++) {
    if (seenNonces[i][0] != '\0' && strcmp(seenNonces[i], nonce) == 0)
      return true;
  }
  return false;
}

static void recordNonce(const char* nonce) {
  strncpy(seenNonces[nonceCursor], nonce, 36);
  seenNonces[nonceCursor][36] = '\0';
  nonceCursor = (nonceCursor + 1) % NONCE_RING_SIZE;
}

// ── HMAC-SHA256 ───────────────────────────────────────────────
static bool verifyHMAC(const char* message, const char* key, const char* expected) {
  uint8_t hmacBytes[32];
  mbedtls_md_context_t ctx;
  mbedtls_md_init(&ctx);
  const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || mbedtls_md_setup(&ctx, info, 1) != 0) {
    mbedtls_md_free(&ctx);
    return false;
  }
  mbedtls_md_hmac_starts(&ctx, (const uint8_t*)key, strlen(key));
  mbedtls_md_hmac_update(&ctx, (const uint8_t*)message, strlen(message));
  mbedtls_md_hmac_finish(&ctx, hmacBytes);
  mbedtls_md_free(&ctx);

  char computed[65];
  for (int i = 0; i < 32; i++) sprintf(computed + i * 2, "%02x", hmacBytes[i]);
  computed[64] = '\0';

  return strcmp(computed, expected) == 0;
}

// ── lock state machine ────────────────────────────────────────
void setState(State newState) {
  state = newState;
  switch (state) {
    case LOCKED:
      Serial.println("[LOCK] Relay engaging -- fridge is LOCKED");
      Serial.flush();
      digitalWrite(RELAY_PIN, LOW);
      doorOpenedWhileUnlocked = false;
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"locked\"}");
      break;
    case UNLOCKED:
      Serial.println("[LOCK] Relay releasing -- fridge is UNLOCKED");
      Serial.println("[LOCK] Open the door, then close it to relock.");
      Serial.flush();
      digitalWrite(RELAY_PIN, HIGH);
      doorOpenedWhileUnlocked = false;
      unlockedAt = millis();
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"unlocked\"}");
      break;
  }
}

// ── OTA update ────────────────────────────────────────────────
void performOTA(const char* url) {
  Serial.print("[OTA] Downloading from: ");
  Serial.println(url);

  WiFiClientSecure otaClient;
  otaClient.setInsecure();
  httpUpdate.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);

  t_httpUpdate_return ret = httpUpdate.update(otaClient, url);
  switch (ret) {
    case HTTP_UPDATE_OK:
      Serial.println("[OTA] Flash OK -- rebooting.");  // device reboots; line won't print
      break;
    case HTTP_UPDATE_NO_UPDATES:
      Serial.println("[OTA] Server returned no update.");
      break;
    case HTTP_UPDATE_FAILED:
      Serial.printf("[OTA] Failed (%d): %s\n",
        httpUpdate.getLastError(),
        httpUpdate.getLastErrorString().c_str());
      break;
  }
}

// ── Broker settings (see "MQTT broker settings" above) ────────
static void copyStr(char* dst, size_t size, const char* src) {
  strncpy(dst, src, size - 1);
  dst[size - 1] = '\0';
}

static void clearCandidate(Preferences& p) {
  p.remove("c_host");
  p.remove("c_port");
  p.remove("c_user");
  p.remove("c_pass");
  p.remove("trial");
  p.remove("fail");
}

// Loads the saved broker settings, else the secrets.h defaults. When an
// mqtt_update is waiting to be tried, loads that instead, clearing the flag
// first so any reboot during the trial lands back on the saved settings.
void loadBrokerConfig() {
  copyStr(broker.host, sizeof(broker.host), MQTT_HOST);
  copyStr(broker.user, sizeof(broker.user), MQTT_USER);
  copyStr(broker.pass, sizeof(broker.pass), MQTT_PASS);
  broker.port = MQTT_PORT;

  Preferences p;
  p.begin("mqtt", false);
  if (p.isKey("host")) {
    p.getString("host", broker.host, sizeof(broker.host));
    p.getString("user", broker.user, sizeof(broker.user));
    p.getString("pass", broker.pass, sizeof(broker.pass));
    broker.port = p.getUShort("port", MQTT_PORT);
  }
  if (p.isKey("c_host")) {
    if (p.getBool("trial", false)) {
      p.putBool("trial", false);
      p.getString("c_host", broker.host, sizeof(broker.host));
      p.getString("c_user", broker.user, sizeof(broker.user));
      p.getString("c_pass", broker.pass, sizeof(broker.pass));
      broker.port = p.getUShort("c_port", MQTT_PORT);
      brokerTrial = true;
    } else {
      // The last trial ended unconfirmed: report why once connected.
      String why = p.getString("fail", "interrupted");
      copyStr(trialFailReport, sizeof(trialFailReport), why.c_str());
      clearCandidate(p);
    }
  }
  p.end();
  Serial.printf("[MQTT] Broker %s:%u%s\n", broker.host, broker.port,
    brokerTrial ? " (trying new settings)" : "");
}

// The backend confirmed through the new broker: keep its settings.
void commitTrial() {
  Preferences p;
  p.begin("mqtt", false);
  p.putString("host", broker.host);
  p.putUShort("port", broker.port);
  p.putString("user", broker.user);
  p.putString("pass", broker.pass);
  clearCandidate(p);
  p.end();
  brokerTrial = false;
  Serial.println("[MQTT] New broker confirmed -- saved.");
  mqtt.publish(TOPIC_EVT, "{\"evt\":\"mqtt_updated\"}");
}

// The new broker didn't work out. Note why and reboot: the trial flag was
// cleared at boot, so the fridge comes back on the settings it had.
void abandonTrial() {
  Serial.printf("[MQTT] New broker failed (%s) -- going back.\n", trialAbandon);
  Preferences p;
  p.begin("mqtt", false);
  p.putString("fail", trialAbandon);
  p.end();
  if (mqtt.connected()) {
    mqtt.publish(TOPIC_STATUS, "offline", true);  // a clean disconnect sends no Last Will
    mqtt.loop();
    delay(200);
    mqtt.disconnect();
  }
  delay(200);
  ESP.restart();
}

// ── MQTT message handler ──────────────────────────────────────
void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  char msg[512];
  unsigned int len = min(length, (unsigned int)sizeof(msg) - 1);
  memcpy(msg, payload, len);
  msg[len] = '\0';

  Serial.print("[MQTT] Received on ");
  Serial.print(topic);
  Serial.print(": ");
  Serial.println(msg);

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, msg);
  if (err) { Serial.println("[CMD]  JSON parse error -- ignoring."); return; }

  const char* cmd   = doc["cmd"]   | "";
  const char* nonce = doc["nonce"] | "";
  long        ts    = doc["ts"]    | 0L;
  const char* sig   = doc["sig"]   | "";

  // 1. Timestamp freshness (only enforced after SNTP sync)
  time_t now = time(nullptr);
  if (now > 1000000000L) {
    long long diff = (long long)now - (long long)ts;
    if (diff < -30LL || diff > 30LL) {
      Serial.println("[AUTH] Stale timestamp -- rejected.");
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"auth_failed\"}");
      return;
    }
  }

  // 2. Nonce replay check
  if (isNonceSeen(nonce)) {
    Serial.println("[AUTH] Replayed nonce -- rejected.");
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"auth_failed\"}");
    return;
  }

  // 3. Build canonical form (keys sorted alphabetically, matching backend signPayload)
  //    and verify HMAC before executing anything
  char canonical[512];
  if (strcmp(cmd, "unlock") == 0) {
    const char* order_id = doc["order_id"] | "";
    snprintf(canonical, sizeof(canonical),
      "{\"cmd\":\"%s\",\"nonce\":\"%s\",\"order_id\":\"%s\",\"ts\":%ld}",
      cmd, nonce, order_id, ts);
  } else if (strcmp(cmd, "ota") == 0) {
    const char* url = doc["url"] | "";
    snprintf(canonical, sizeof(canonical),
      "{\"cmd\":\"%s\",\"nonce\":\"%s\",\"ts\":%ld,\"url\":\"%s\"}",
      cmd, nonce, ts, url);
  } else if (strcmp(cmd, "lock") == 0 || strcmp(cmd, "reboot") == 0 || strcmp(cmd, "wifi_reset") == 0 ||
             strcmp(cmd, "mqtt_confirm") == 0) {
    snprintf(canonical, sizeof(canonical),
      "{\"cmd\":\"%s\",\"nonce\":\"%s\",\"ts\":%ld}",
      cmd, nonce, ts);
  } else if (strcmp(cmd, "wifi_update") == 0) {
    const char* newSsid = doc["ssid"]     | "";
    const char* newPass = doc["password"] | "";
    // Keys inserted alphabetically so ArduinoJson preserves order: cmd,nonce,password,ssid,ts
    JsonDocument cDoc;
    cDoc["cmd"]      = cmd;
    cDoc["nonce"]    = nonce;
    cDoc["password"] = newPass;
    cDoc["ssid"]     = newSsid;
    cDoc["ts"]       = ts;
    serializeJson(cDoc, canonical, sizeof(canonical));
  } else if (strcmp(cmd, "mqtt_update") == 0) {
    // Inserted alphabetically, as above: cmd,host,nonce,pass,port,ts,user
    JsonDocument cDoc;
    cDoc["cmd"]   = cmd;
    cDoc["host"]  = doc["host"] | "";
    cDoc["nonce"] = nonce;
    cDoc["pass"]  = doc["pass"] | "";
    cDoc["port"]  = doc["port"] | 0L;
    cDoc["ts"]    = ts;
    cDoc["user"]  = doc["user"] | "";
    serializeJson(cDoc, canonical, sizeof(canonical));
  } else {
    Serial.println("[CMD]  Unrecognised command -- ignored.");
    return;
  }

  if (!verifyHMAC(canonical, DEVICE_SECRET, sig)) {
    Serial.println("[AUTH] HMAC mismatch -- rejected.");
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"auth_failed\"}");
    return;
  }

  recordNonce(nonce);

  // 4. Execute verified command
  if (strcmp(cmd, "unlock") == 0) {
    if (state == LOCKED) {
      Serial.println("[CMD]  Unlock command verified.");
      setState(UNLOCKED);
    } else {
      Serial.println("[CMD]  Already unlocked.");
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"already_unlocked\"}");
    }
  } else if (strcmp(cmd, "ota") == 0) {
    const char* url = doc["url"] | "";
    strncpy(otaUrl, url, sizeof(otaUrl) - 1);
    otaUrl[sizeof(otaUrl) - 1] = '\0';
    otaPending = true;
    Serial.println("[OTA]  Update scheduled.");
  } else if (strcmp(cmd, "lock") == 0) {
    Serial.println("[CMD]  Force lock verified.");
    setState(LOCKED);
  } else if (strcmp(cmd, "reboot") == 0) {
    Serial.println("[CMD]  Reboot command verified.");
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"rebooting\"}");
    mqtt.loop();
    delay(200);
    ESP.restart();
  } else if (strcmp(cmd, "wifi_update") == 0) {
    Serial.println("[CMD]  WiFi update command verified.");
    Preferences prefs;
    prefs.begin("wifi", false);
    prefs.putString("ssid", doc["ssid"]     | "");
    prefs.putString("pass", doc["password"] | "");
    prefs.end();
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"wifi_updating\"}");
    mqtt.loop();
    delay(200);
    ESP.restart();
  } else if (strcmp(cmd, "wifi_reset") == 0) {
    Serial.println("[CMD]  WiFi reset command verified.");
    Preferences prefs;
    prefs.begin("wifi", false);
    prefs.clear();
    prefs.end();
    WiFiManager wm;
    wm.resetSettings();
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"wifi_reset\"}");
    mqtt.loop();
    delay(200);
    ESP.restart();
  } else if (strcmp(cmd, "mqtt_update") == 0) {
    const char* host = doc["host"] | "";
    long        port = doc["port"] | 0L;
    const char* user = doc["user"] | "";
    const char* pass = doc["pass"] | "";
    if (!*host || strlen(host) >= sizeof(broker.host) || port < 1 || port > 65535 ||
        strlen(user) >= sizeof(broker.user) || strlen(pass) >= sizeof(broker.pass)) {
      Serial.println("[CMD]  Broker update rejected -- bad settings.");
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"mqtt_update_failed\",\"reason\":\"bad settings\"}");
      return;
    }
    Serial.println("[CMD]  Broker update verified -- rebooting to try it.");
    Preferences p;
    p.begin("mqtt", false);
    p.putString("c_host", host);
    p.putUShort("c_port", (uint16_t)port);
    p.putString("c_user", user);
    p.putString("c_pass", pass);
    p.remove("fail");
    p.putBool("trial", true);
    p.end();
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"mqtt_updating\"}");
    mqtt.publish(TOPIC_STATUS, "offline", true);  // a clean disconnect sends no Last Will
    mqtt.loop();
    delay(200);
    mqtt.disconnect();
    delay(200);
    ESP.restart();
  } else if (strcmp(cmd, "mqtt_confirm") == 0) {
    if (brokerTrial) commitTrial();
  }
}

// ── WiFi ──────────────────────────────────────────────────────
void connectWifi() {
  Preferences prefs;
  prefs.begin("wifi", true);
  String savedSsid = prefs.getString("ssid", "");
  String savedPass = prefs.getString("pass", "");
  prefs.end();

  if (savedSsid.length() > 0) {
    Serial.printf("[WIFI] Trying saved network: %s\n", savedSsid.c_str());
    WiFi.begin(savedSsid.c_str(), savedPass.c_str());
    unsigned long t = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t < 10000) {
      delay(500);
      Serial.print(".");
    }
    Serial.println();
  }

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[WIFI] Starting setup AP: FridgeSetup");
    WiFiManager wm;
    wm.resetSettings(); // clear any ESP32-internal saved credentials so portal is forced
    wm.setConfigPortalTimeout(180);
    if (!wm.autoConnect("FridgeSetup")) {
      Serial.println("[WIFI] Setup portal timed out -- rebooting.");
      ESP.restart();
    }
    prefs.begin("wifi", false);
    prefs.putString("ssid", WiFi.SSID());
    prefs.putString("pass", WiFi.psk());
    prefs.end();
  }

  Serial.printf("[WIFI] Connected to %s  IP: %s\n",
    WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
}

// ── NTP time sync ─────────────────────────────────────────────
void syncTime() {
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  Serial.print("[SNTP] Syncing time");
  time_t now = 0;
  for (int i = 0; i < 20 && now < 1000000000L; i++) {
    delay(500);
    now = time(nullptr);
    Serial.print(".");
  }
  Serial.println();
  if (now > 1000000000L) {
    Serial.println("[SNTP] Time synced.");
  } else {
    Serial.println("[SNTP] Sync failed -- timestamp checks disabled.");
  }
}

// ── MQTT connect (also sets Last Will) ───────────────────────
// Single non-blocking attempt; returns true on success.
bool tryMqttConnect() {
  if (brokerTrial && !trialStartedAt) trialStartedAt = millis();
  Serial.print("[MQTT] Connecting...");
  bool ok = mqtt.connect(
    DEVICE_ID,
    broker.user, broker.pass,
    TOPIC_STATUS, 1, true, "offline"
  );
  if (ok) {
    Serial.println(" connected.");
    mqtt.publish(TOPIC_STATUS, "online", true);
    mqtt.subscribe(TOPIC_CMD);
    Serial.print("[MQTT] Subscribed to ");
    Serial.println(TOPIC_CMD);
    if (brokerTrial) {
      // Asks the backend to confirm through this broker (mqtt_confirm).
      if (!trialConnected) { trialConnected = true; trialConnectedAt = millis(); }
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"mqtt_trial\"}");
    }
    if (trialFailReport[0]) {
      char evt[96];
      snprintf(evt, sizeof(evt), "{\"evt\":\"mqtt_update_failed\",\"reason\":\"%s\"}", trialFailReport);
      mqtt.publish(TOPIC_EVT, evt);
      trialFailReport[0] = '\0';
    }
  } else {
    Serial.print(" failed rc=");
    Serial.println(mqtt.state());
    // Once connected, the confirm deadline in loop() covers any later drop.
    if (brokerTrial && !trialConnected && !trialAbandon[0] &&
        millis() - trialStartedAt >= TRIAL_CONNECT_MS)
      snprintf(trialAbandon, sizeof(trialAbandon), "couldn't connect (rc=%d)", mqtt.state());
  }
  return ok;
}

// Blocking connect used at boot and after OTA failure (the fridge is locked
// both times, so a failed broker trial can reboot right away).
void connectMqtt() {
  while (!tryMqttConnect()) {
    if (trialAbandon[0]) abandonTrial();
    Serial.println("[MQTT] Retrying in 5s.");
    delay(5000);
  }
}

// ── setup ─────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  Serial.println("----------------------------------------");
  Serial.println("  Onigiri Fridge -- booting...");
  Serial.printf("  %s\n", FIRMWARE_TAG);
  Serial.println("----------------------------------------");

  snprintf(TOPIC_CMD,    sizeof(TOPIC_CMD),    "fridge/%s/cmd",    DEVICE_ID);
  snprintf(TOPIC_EVT,    sizeof(TOPIC_EVT),    "fridge/%s/evt",    DEVICE_ID);
  snprintf(TOPIC_STATUS, sizeof(TOPIC_STATUS), "fridge/%s/status", DEVICE_ID);

  memset(seenNonces, 0, sizeof(seenNonces));

  pinMode(RELAY_PIN, OUTPUT);
  pinMode(DOOR_PIN,  INPUT_PULLUP);

  bool doorClosed = (digitalRead(DOOR_PIN) == LOW);
  lastDoorClosed = doorClosed;
  Serial.print("[DOOR] Initial door state: ");
  Serial.println(doorClosed ? "CLOSED" : "OPEN");

  setState(LOCKED);

  loadBrokerConfig();
  connectWifi();
  syncTime();

  wifiClient.setInsecure();
  wifiClient.setHandshakeTimeout(30);  // seconds; the default 120 stalls a broker trial
  mqtt.setServer(broker.host, broker.port);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(512);

  connectMqtt();

  char wifiEvt[192];
  snprintf(wifiEvt, sizeof(wifiEvt),
    "{\"evt\":\"wifi_info\",\"ssid\":\"%s\",\"rssi\":%d,\"version\":\"%s\"}",
    WiFi.SSID().c_str(), WiFi.RSSI(), FIRMWARE_VERSION);
  mqtt.publish(TOPIC_EVT, wifiEvt);
}

// ── loop ──────────────────────────────────────────────────────
void loop() {
  // OTA takes priority: lock fridge, flush publish, download, flash, reboot
  if (otaPending) {
    otaPending = false;
    setState(LOCKED);
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"ota_start\"}");
    mqtt.loop();   // flush the publish before disconnecting
    delay(200);
    mqtt.disconnect();
    performOTA(otaUrl);
    // Only reached on OTA failure — reconnect and report
    connectMqtt();
    mqtt.publish(TOPIC_EVT, "{\"evt\":\"ota_failed\"}");
    return;
  }

  if (!mqtt.connected()) {
    unsigned long now = millis();
    if (now - lastReconnectAttempt >= RECONNECT_INTERVAL_MS) {
      lastReconnectAttempt = now;
      tryMqttConnect();
    }
  }
  mqtt.loop();

  // A broker trial that failed, or went unconfirmed too long, reboots back
  // to the previous settings -- once locked, so an unlock isn't cut off.
  if (brokerTrial) {
    if (!trialAbandon[0] && trialConnected && millis() - trialConnectedAt >= TRIAL_CONFIRM_MS)
      copyStr(trialAbandon, sizeof(trialAbandon), "not confirmed in time");
    if (trialAbandon[0] && state == LOCKED) abandonTrial();
  }

  // Door sensing
  bool doorClosed = (digitalRead(DOOR_PIN) == LOW);
  if (doorClosed != lastDoorClosed) {
    lastDoorClosed = doorClosed;
    Serial.print("[DOOR] Door is now: ");
    Serial.println(doorClosed ? "CLOSED" : "OPEN");
    mqtt.publish(TOPIC_EVT, doorClosed
      ? "{\"evt\":\"door_closed\"}"
      : "{\"evt\":\"door_open\"}");
  }

  // Serial 'u' kept for local debugging
  if (Serial.available()) {
    char c = Serial.read();
    if (c == 'u' && state == LOCKED) {
      Serial.println("[CMD]  Serial unlock.");
      setState(UNLOCKED);
    }
    if (c == 'r') {
      Preferences prefs;
      prefs.begin("wifi", false);
      prefs.clear();
      prefs.end();
      Serial.println("[WIFI] Credentials cleared -- rebooting into setup AP.");
      delay(500);
      ESP.restart();
    }
    if (c == 'm') {
      // Reflashing keeps NVS, so this is how secrets.h's broker comes back.
      Preferences prefs;
      prefs.begin("mqtt", false);
      prefs.clear();
      prefs.end();
      Serial.println("[MQTT] Saved broker settings cleared -- rebooting with secrets.h's.");
      delay(500);
      ESP.restart();
    }
  }

  // Lock state machine
  if (state == UNLOCKED) {
    if (!doorClosed && !doorOpenedWhileUnlocked) {
      Serial.println("[DOOR] Door opened while unlocked -- will relock on close.");
      doorOpenedWhileUnlocked = true;
    }
    // Timeout: door never opened — trigger refund path on backend
    if (!doorOpenedWhileUnlocked && (millis() - unlockedAt >= UNLOCK_TIMEOUT_MS)) {
      Serial.println("[LOCK] Unlock timeout -- door never opened.");
      mqtt.publish(TOPIC_EVT, "{\"evt\":\"unlock_timeout\"}");
      setState(LOCKED);
    }
    if (doorOpenedWhileUnlocked && doorClosed) {
      Serial.println("[LOCK] Door closed -- waiting for relock delay.");
      delay(RELOCK_DELAY_MS);
      // Re-check door is still closed after the delay
      doorClosed = (digitalRead(DOOR_PIN) == LOW);
      if (doorClosed) {
        Serial.println("[LOCK] Relocking.");
        setState(LOCKED);
      } else {
        Serial.println("[LOCK] Door reopened during delay -- waiting.");
        // doorOpenedWhileUnlocked remains true; will retry on next close
      }
    }
  }

  // Heartbeat
  if (millis() - lastHeartbeat >= HEARTBEAT_MS) {
    lastHeartbeat = millis();
    mqtt.publish(TOPIC_STATUS, "online", true);
    Serial.println("[MQTT] Heartbeat.");
  }
}
