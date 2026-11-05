#pragma once
#include <Arduino.h>

// ═══════════════════════════════════════════════════════════════
//  Simple battery module — DIY MORE ESP32 DHT11 Soil Sensor (012592)
//  Step 1: read the pin voltage (filtered)
//  Step 2: convert to battery voltage (calibrated) and percent
//  Step 3: you publish the result over MQTT (see main sketch)
// ═══════════════════════════════════════════════════════════════

#define BATT_PIN        34      // ADC1 pin, safe to use with WiFi on
#define BATT_SAMPLES    16      // readings per measurement
#define BATT_ATTEN      ADC_0db // pin only carries ~140 mV, use finest range

// ── CALIBRATION (the only two numbers you ever tune) ────────────
// Real battery voltage = pinVoltage * BATT_GAIN + BATT_OFFSET_V
// Start with GAIN = 26.0 and OFFSET = 0.0, then follow the
// calibration steps to refine them with a multimeter.
#define BATT_GAIN       26.0f
#define BATT_OFFSET_V   0.0f

// Smoothing: 0.0 = no smoothing, closer to 1.0 = slower/steadier
#define BATT_SMOOTHING  0.8f

struct BatteryReading {
  float pinMv;     // voltage at the ADC pin (mV)
  float voltage;   // battery voltage (V)
  float percent;   // 0-100 %
};

// ── Step 1: read the pin voltage ────────────────────────────────
// Takes several samples, sorts them, throws away the lowest and
// highest, and averages the rest. This removes random ADC spikes.
float batteryReadPinMv() {
  float s[BATT_SAMPLES];
  for (int i = 0; i < BATT_SAMPLES; i++) {
    s[i] = analogReadMilliVolts(BATT_PIN);
    delay(5);
  }
  // insertion sort
  for (int i = 1; i < BATT_SAMPLES; i++) {
    float key = s[i];
    int j = i - 1;
    while (j >= 0 && s[j] > key) { s[j + 1] = s[j]; j--; }
    s[j + 1] = key;
  }
  float sum = 0;
  for (int i = 2; i < BATT_SAMPLES - 2; i++) sum += s[i];  // skip 2 lowest + 2 highest
  return sum / (BATT_SAMPLES - 4);
}

// ── Step 2a: voltage → percent (18650 Li-ion curve) ─────────────
// Li-ion is NOT linear, so we interpolate between known points.
float batteryPercentFromVoltage(float v) {
  static const float curve[][2] = {
    {3.00, 0},  {3.30, 5},  {3.40, 10}, {3.50, 20}, {3.60, 30},
    {3.65, 40}, {3.70, 50}, {3.75, 60}, {3.80, 70}, {3.90, 80},
    {4.00, 90}, {4.10, 95}, {4.20, 100},
  };
  const int n = sizeof(curve) / sizeof(curve[0]);

  if (v <= curve[0][0])     return 0;
  if (v >= curve[n - 1][0]) return 100;

  for (int i = 1; i < n; i++) {
    if (v <= curve[i][0]) {
      float v0 = curve[i - 1][0], p0 = curve[i - 1][1];
      float v1 = curve[i][0],     p1 = curve[i][1];
      return p0 + (v - v0) * (p1 - p0) / (v1 - v0);
    }
  }
  return 0;
}

// ── Step 2b: the one function you call ──────────────────────────
BatteryReading readBattery() {
  static bool  first    = true;
  static float smoothed = 0;

  BatteryReading r;
  r.pinMv = batteryReadPinMv();

  float v = (r.pinMv / 1000.0f) * BATT_GAIN + BATT_OFFSET_V;

  if (first) { smoothed = v; first = false; }
  else       { smoothed = BATT_SMOOTHING * smoothed + (1.0f - BATT_SMOOTHING) * v; }

  r.voltage = smoothed;
  r.percent = batteryPercentFromVoltage(smoothed);
  return r;
}

void batteryBegin() {
  analogReadResolution(12);
  analogSetPinAttenuation(BATT_PIN, BATT_ATTEN);
}