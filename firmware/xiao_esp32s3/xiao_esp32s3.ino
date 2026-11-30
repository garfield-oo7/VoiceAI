#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <esp_camera.h>

#include "secrets.h"

constexpr uint32_t kFrameIntervalMs = 2000;
constexpr uint32_t kWiFiRetryIntervalMs = 10000;
constexpr uint16_t kHttpTimeoutMs = 3000;
constexpr char kFramePath[] = "/frame";

bool cameraReady = false;
uint32_t lastWiFiAttemptMs = 0;

esp_err_t initializeCamera() {
  camera_config_t config = {};

  // Espressif CameraWebServer pin map for CAMERA_MODEL_XIAO_ESP32S3.
  config.pin_pwdn = -1;
  config.pin_reset = -1;
  config.pin_xclk = 10;
  config.pin_sccb_sda = 40;
  config.pin_sccb_scl = 39;
  config.pin_d7 = 48;
  config.pin_d6 = 11;
  config.pin_d5 = 12;
  config.pin_d4 = 14;
  config.pin_d3 = 16;
  config.pin_d2 = 18;
  config.pin_d1 = 17;
  config.pin_d0 = 15;
  config.pin_vsync = 38;
  config.pin_href = 47;
  config.pin_pclk = 13;

  config.xclk_freq_hz = 20000000;
  config.ledc_timer = LEDC_TIMER_0;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = FRAMESIZE_VGA;
  config.jpeg_quality = 12;
  config.fb_count = 2;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.grab_mode = CAMERA_GRAB_LATEST;

  return esp_camera_init(&config);
}

void postFrame(const camera_fb_t &frame) {
  WiFiClient client;
  HTTPClient http;
  if (!http.begin(client, SERVER_HOST, SERVER_PORT, kFramePath)) {
    Serial.printf("POST %s setup failed, %zu bytes\n", kFramePath, frame.len);
    return;
  }

  http.setConnectTimeout(kHttpTimeoutMs);
  http.setTimeout(kHttpTimeoutMs);
  http.setReuse(false);
  http.addHeader("Content-Type", "image/jpeg");
  http.addHeader("X-Frame-Token", FRAME_TOKEN);

  const int status = http.POST(frame.buf, frame.len);
  http.end();
  Serial.printf("POST %s -> %d, %zu bytes\n", kFramePath, status, frame.len);
}

void setup() {
  Serial.begin(115200);

  if (!psramFound()) {
    Serial.println("PSRAM unavailable. Enable OPI PSRAM in Arduino IDE and reflash.");
    return;
  }

  const esp_err_t error = initializeCamera();
  if (error != ESP_OK) {
    Serial.printf("Camera init failed (0x%x). Check the Sense camera connection.\n",
                  static_cast<unsigned int>(error));
    return;
  }
  cameraReady = true;
  Serial.println("Camera ready (640x480 JPEG, two PSRAM buffers).");

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  Serial.printf("Connecting to Wi-Fi for http://%s:%u%s\n", SERVER_HOST,
                static_cast<unsigned int>(SERVER_PORT), kFramePath);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWiFiAttemptMs = millis();
}

void loop() {
  delay(20);
  if (!cameraReady) {
    return;
  }

  const uint32_t now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWiFiAttemptMs >= kWiFiRetryIntervalMs) {
      lastWiFiAttemptMs = now;
      Serial.println("Wi-Fi disconnected. Retrying connection.");
      WiFi.reconnect();
    }
    return;
  }

  static uint32_t lastFrameAttemptMs = now - kFrameIntervalMs;
  if (now - lastFrameAttemptMs < kFrameIntervalMs) {
    return;
  }
  lastFrameAttemptMs = now;

  camera_fb_t *frame = esp_camera_fb_get();
  if (frame == nullptr) {
    Serial.println("Camera capture failed.");
    return;
  }

  postFrame(*frame);
  esp_camera_fb_return(frame);
}
