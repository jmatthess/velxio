# JM Air Sen66

The installed firmware uses [Matter over Thread](matter/README.md). See that guide for pairing, Home Assistant controls and the default one-minute average.

## Alternative ESPHome configuration


Use a XIAO ESP32-C6 and a bare Sensirion SEN66 with the Home Assistant ESPHome integration over Thread. You need a working Thread border router and IPv6 connectivity between Home Assistant and the Thread network. There is no Matter pairing code.

## Wire the sensor

Disconnect power first. Check pin numbering against [Sensirion figure 4 and table 16](https://sensirion.com/media/documents/FAFC548D/6731FFFA/Sensirion_Datasheet_SEN6x.pdf#page=16). The table uses [XIAO ESP32-C6 pin labels](https://wiki.seeedstudio.com/xiao_esp32c6_getting_started/).

| SEN66 pin | Signal | XIAO |
| --- | --- | --- |
| 1 | VDD | 3V3 |
| 2 | Ground | GND |
| 3 | SDA | D10 (GPIO18) |
| 4 | SCL | D9 (GPIO20) |
| 5 | Duplicate ground | Leave open |
| 6 | Duplicate VDD | Leave open |

Remove any wires from D0, D1, D4 and D5 to the sensor. Pins 1 and 6 connect inside the sensor. So do pins 2 and 5. Never feed the bare sensor 5 V or power it from a GPIO. Allow for 350 mA peaks on the 3.3 V rail. Fit one 10 kΩ pull-up from SDA to 3V3 and another from SCL to 3V3 unless already fitted.

## Connect Home Assistant

1. In Home Assistant open Settings > Devices & services > Thread > Configure. Open the network information for your preferred network. Copy the active dataset as a hexadecimal string from the [Thread information](https://esphome.io/components/openthread/#dataset-tlv-configuration).
2. Copy `secrets.example.yaml` to `secrets.yaml` beside `home-sensor.yaml`. If using ESPHome Device Builder, merge the two entries into its secrets. Replace the placeholders. Generate a unique API key with `python -c "import secrets, base64; print(base64.b64encode(secrets.token_bytes(32)).decode())"`. Keep both values private.
3. Use ESPHome 2026.12.1. Connect the XIAO by USB. From this folder run `esphome run home-sensor.yaml` and select the board's serial port. Alternatively use Install in Device Builder over USB. Future firmware updates also use USB.
4. Check the serial logs for the SEN66 at I²C address `0x6B` and a Thread IPv6 address. If the sensor is missing, disconnect power and check SDA, SCL and the pull-ups.
5. Under Settings > Devices & services, add the discovered ESPHome device and enter the API key. If discovery fails, add ESPHome manually using the device's reachable Thread IPv6 address and port 6053.

## Check the readings

Expect PM1, PM2.5, PM4, PM10, humidity, temperature, VOC index, NOx index and CO₂. The [SEN66](https://esphome.io/components/sensor/sen6x/) runs continuously. Each channel publishes the mean of 15 valid one-minute samples. Warm-up and missing values can extend the interval. The windows start on the device and do not align to clock quarter hours.

Open History after two windows. Keep the entities included in [Recorder](https://www.home-assistant.io/integrations/recorder/) for rolling history. The default retention is 10 days. The board keeps the current window in RAM. Restarting discards it. Home Assistant misses historical points during outages.

Run `python verify.py` in an ESPHome environment to validate the configuration and generate C++ with test credentials. This check does not flash a device.
