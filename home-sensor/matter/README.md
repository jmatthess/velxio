# JM Air Sen66

The XIAO ESP32-C6 runs Matter over Thread. The SEN66 connects to 3V3 and GND, with SDA on D10 (GPIO18) and SCL on D9 (GPIO20). Leave sensor pins 5 and 6 open. Use 10 kΩ pull-ups to 3V3 on both data lines if absent.

## Pair and share

1. Power the board near the Thread border router. Read its 11-digit code on the USB serial console at 115200 baud. Keep it private. The board checks once a second and reopens expired pairing windows while unpaired. It waits for any active commissioning attempt to finish and stops renewal after pairing.
2. In the Alexa app add a Matter device using the manual code. The firmware uses Espressif development attestation credentials. Alexa may reject uncertified hardware or an unsupported device type.
3. After pairing, use Alexa's Matter sharing option to generate a new pairing code. In the Home Assistant Companion app, add a Matter device that is already in use and enter the sharing code. The original setup code does not open a new commissioning window.
4. Home Assistant Matter should expose temperature, humidity, CO₂, PM1, PM2.5 and PM10. Copy the sibling `custom_components/sen66_matter` directory into Home Assistant's `/config/custom_components/` and restart Core if it is not installed yet.
5. In Settings > Devices & services > Add integration choose **SEN66 Matter** and select the matching node. Check for PM4, VOC index and NOx index. History uses Home Assistant Recorder. The board does not backfill outages.

## Tune the sensor

The first reading appears after startup. Gas channels can remain unavailable during warm-up. After that, the board publishes non-overlapping averages. Each channel ignores unavailable samples. A change to either control starts a fresh window.

| Control | Range | Default |
| --- | --- | --- |
| Sampling interval | 1 to 300 seconds | 10 seconds |
| Averaging length | 1 to 900 samples | 6 samples |

Multiply the two settings to get the nominal publish interval. For a 15-minute average use 10 seconds and 90 samples. Data-ready checks and retries can extend the interval. The sensor produces a frame each second. Individual channels such as CO₂ can update more slowly. The custom integration polls at the window interval, capped at 60 seconds between polls.

## Build and verify

Use Arduino ESP32 core 4.0.0. From this folder run the following command.

```sh
arduino-cli compile --fqbn esp32:esp32:XIAO_ESP32C6:PartitionScheme=matter,CDCOnBoot=cdc --export-binaries HomeSensor
```

Use the Matter 4 MB partition layout. Preserve NVS when updating to retain commissioning credentials and settings. A full flash erase removes them. Check the console for `Matter update=1`, all nine values after warm-up and `Thread=1 commissioned=1` after onboarding.

The air quality endpoint exposes vendor cluster `0xFFF1FC66`. Attributes 0 to 2 are nullable floats for PM4 in µg/m³, VOC index and NOx index. Attributes 3 and 4 report the applied interval and sample count. Home Assistant Matter Server 1.5.5 rejects writes to unknown clusters. This firmware uses the writable User Label list on the air quality endpoint for `sample_s` and `samples`. The board validates them and persists applied settings in NVS. The integration checks the effective values after each change. This convention is specific to this firmware.
