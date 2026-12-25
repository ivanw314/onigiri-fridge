#pragma once

// WiFi credentials are now stored in NVS via WiFiManager.
// On first boot, the device creates a "FridgeSetup" AP for provisioning.
// WIFI_SSID and WIFI_PASS are no longer needed here.

// Default MQTT broker (port 8883). Used until the admin panel moves the
// fridge to another broker; that one is saved in NVS and wins from then on.
const char* MQTT_HOST = "YOUR_BROKER_HOST";
const char* MQTT_USER = "YOUR_FRIDGE_USERNAME";
const char* MQTT_PASS = "YOUR_FRIDGE_PASSWORD";

// Device
const char* DEVICE_ID     = "onigiri";
const char* DEVICE_SECRET = "YOUR_DEVICE_SECRET";
