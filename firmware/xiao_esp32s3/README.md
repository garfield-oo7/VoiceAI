# Flash the Sidekick camera

1. In Arduino IDE Boards Manager, install the `esp32` core by Espressif Systems.
   Open `xiao_esp32s3.ino` and select **XIAO_ESP32S3** as the board. Set **PSRAM**
   to **OPI PSRAM** and **USB CDC On Boot** to **Enabled**.
2. Connect the laptop and the XIAO to the same phone hotspot. Use a 2.4 GHz
   hotspot. On macOS, run `ipconfig getifaddr en0` after joining to find the
   laptop's Wi-Fi IP address.
3. Copy `secrets.h.example` to `secrets.h` in the sketch folder. Set `WIFI_SSID`
   and `WIFI_PASSWORD` to the hotspot credentials. Set `SERVER_HOST` to the
   laptop's LAN IP address. Keep `SERVER_PORT` at `3000` unless the server uses
   a different port. Set `FRAME_TOKEN` to the server's `XIAO_TOKEN`; without it
   the server answers `POST /frame -> 403`.
4. Start the laptop server and make sure it accepts connections from the hotspot.
   Connect the XIAO ESP32-S3 Sense over USB, select its port, and upload.
5. Open Serial Monitor at `115200`. Look for `Camera ready` and repeated lines
   like `POST /frame -> 200, 32456 bytes`. Reset the board if you missed the
   startup messages. If camera initialization fails, check that the Sense
   expansion board and camera ribbon are fully seated.
6. Turn the hotspot off and back on to check that uploads resume. If you see
   negative HTTP codes, check that the server listens on the LAN and that the
   laptop firewall allows the configured port.

The sketch sends one raw 640×480 JPEG per request. Change `kFrameIntervalMs` in
the sketch to adjust the default two-second interval.

The pin map comes from Espressif's `CAMERA_MODEL_XIAO_ESP32S3` example and matches
Seeed's GPIO table. [Espressif CameraWebServer pin map](https://github.com/espressif/arduino-esp32/blob/master/libraries/ESP32/examples/Camera/CameraWebServer/camera_pins.h) · [Seeed XIAO ESP32-S3 Sense pinout](https://wiki.seeedstudio.com/xiao_esp32s3_getting_started/#pin-map)
