#include <Matter.h>
#include <Preferences.h>
#include <app/server/Server.h>
#include <app/server/CommissioningWindowManager.h>
#include <platform/DeviceInfoProvider.h>
#include "Sen66.h"

using namespace esp_matter;
using namespace chip::app::Clusters;

class AirSensor : public MatterEndPoint {
  static constexpr uint32_t extra = 0xFFF1FC66;

  bool attributeChangeCB(uint16_t, uint32_t, uint32_t, esp_matter_attr_val_t *) override {
    return true;
  }

  bool publishFloat(uint32_t clusterId, uint32_t attributeId, float value) {
    auto data = esp_matter_nullable_float(isfinite(value) ? nullable<float>(value) : nullable<float>());
    return updateAttributeVal(clusterId, attributeId, &data);
  }

public:
  bool begin(Schedule settings) {
    using namespace esp_matter::cluster;
    using namespace chip::app::Clusters::detail;
    if (!ensureMatterNode()) return false;
    endpoint::air_quality_sensor::config_t air{};
    auto *ep = endpoint::air_quality_sensor::create(node::get(), &air, ENDPOINT_FLAG_NONE, this);
    if (!ep) return false;
    user_label::config_t labels{};
    if (!user_label::create(ep, &labels, CLUSTER_FLAG_SERVER)) return false;
    concentration_measurement::config_t config{};
    config.measurement_medium = chip::to_underlying(MeasurementMediumEnum::kAir);
    config.feature_flags = concentration_measurement::feature::numeric_measurement::get_id();
    auto &numeric = config.features.numeric_measurement;
    numeric.measured_value = nullable<float>();
    numeric.min_measured_value = nullable<float>();
    numeric.max_measured_value = nullable<float>();
    numeric.measurement_unit = chip::to_underlying(MeasurementUnitEnum::kUgm3);
    if (!pm1_concentration_measurement::create(ep, &config, CLUSTER_FLAG_SERVER) ||
        !pm25_concentration_measurement::create(ep, &config, CLUSTER_FLAG_SERVER) ||
        !pm10_concentration_measurement::create(ep, &config, CLUSTER_FLAG_SERVER)) return false;
    numeric.measurement_unit = chip::to_underlying(MeasurementUnitEnum::kPpm);
    if (!carbon_dioxide_concentration_measurement::create(ep, &config, CLUSTER_FLAG_SERVER)) return false;
    auto *custom = esp_matter::cluster::create(ep, extra, CLUSTER_FLAG_SERVER);
    if (!custom || !global::attribute::create_cluster_revision(custom, 1) ||
        !global::attribute::create_feature_map(custom, 0)) return false;
    for (unsigned id = 0; id < 3; ++id) {
      if (!esp_matter::attribute::create(custom, id, ATTRIBUTE_FLAG_READABLE | ATTRIBUTE_FLAG_NULLABLE,
                                          esp_matter_nullable_float(nullable<float>()))) return false;
    }
    return esp_matter::attribute::create(custom, 3, ATTRIBUTE_FLAG_READABLE, esp_matter_uint16(settings.seconds)) &&
           esp_matter::attribute::create(custom, 4, ATTRIBUTE_FLAG_READABLE, esp_matter_uint16(settings.samples)) &&
           registerCreatedEndpoint(ep);
  }

  bool readSettings(Schedule &settings) {
    lock::ScopedChipStackLock guard(portMAX_DELAY);
    auto *provider = chip::DeviceLayer::GetDeviceInfoProvider();
    if (!provider) return false;
    auto *iterator = provider->IterateUserLabel(getEndPointId());
    if (!iterator) return false;
    chip::DeviceLayer::DeviceInfoProvider::UserLabelType item;
    Schedule next = settings;
    while (iterator->Next(item)) {
      if (item.value.empty() || item.value.size() > 3) continue;
      uint16_t value = 0;
      for (char digit : item.value) {
        if (digit < '0' || digit > '9') {
          value = 0;
          break;
        }
        value = value * 10 + digit - '0';
      }
      if (item.label.data_equal(chip::CharSpan::fromCharString("sample_s"))) next.seconds = value;
      if (item.label.data_equal(chip::CharSpan::fromCharString("samples"))) next.samples = value;
    }
    iterator->Release();
    if (!next.valid() || (next.seconds == settings.seconds && next.samples == settings.samples)) return false;
    auto seconds = esp_matter_uint16(next.seconds);
    auto samples = esp_matter_uint16(next.samples);
    if (!updateAttributeVal(extra, 3, &seconds) || !updateAttributeVal(extra, 4, &samples)) return false;
    settings = next;
    return true;
  }

  bool publish(const Reading &r) {
    lock::ScopedChipStackLock guard(portMAX_DELAY);
    bool ok = publishFloat(Pm1ConcentrationMeasurement::Id, 0, r.pm1);
    ok &= publishFloat(Pm25ConcentrationMeasurement::Id, 0, r.pm25);
    ok &= publishFloat(Pm10ConcentrationMeasurement::Id, 0, r.pm10);
    ok &= publishFloat(CarbonDioxideConcentrationMeasurement::Id, 0, r.co2);
    ok &= publishFloat(extra, 0, r.pm4);
    ok &= publishFloat(extra, 1, r.voc);
    ok &= publishFloat(extra, 2, r.nox);
    return ok;
  }
};

Sen66 sensor;
Schedule settings;
AirSensor air;
MatterTemperatureSensor temperature;
MatterHumiditySensor humidity;

void haltSetup(const char *reason) {
  for (;;) {
    Serial.println(reason);
    delay(3000);
  }
}

void setup() {
  Serial.begin(115200);
  delay(1200);
  Preferences prefs;
  if (!prefs.begin("sen66")) haltSetup("Cannot access commissioning settings");
  uint32_t pin = prefs.getUInt("passcode", 0);
  if (!pin) {
    do {
      pin = 10000000 + esp_random() % 90000000;
    } while (!Matter.setSetupPasscode(pin));
    if (!prefs.putUInt("passcode", pin)) haltSetup("Cannot save passcode");
  }
  Schedule saved;
  if (prefs.getBytesLength("schedule") == sizeof(saved) &&
      prefs.getBytes("schedule", &saved, sizeof(saved)) == sizeof(saved) && saved.valid()) settings = saved;
  prefs.end();
  if (!Matter.selectNetwork(MATTER_NETWORK_THREAD) || !Matter.setSetupPasscode(pin) ||
      !Matter.setSetupDiscriminator(0xA66)) haltSetup("Thread setup failed");
  constexpr char name[] = "JM Air Sen66";
  if (!Matter.setProductName(name) || !Matter.setDeviceName(name)) haltSetup("Matter name rejected");
  if (!air.begin(settings) || !temperature.begin() || !humidity.begin()) haltSetup("Endpoint setup failed");
  Matter.begin();
  if (!Matter.isStackStarted()) haltSetup("Matter startup failed");
  sensor.configure(settings);
  sensor.begin();
}

void maintainPairing() {
  lock::ScopedChipStackLock guard(portMAX_DELAY);
  auto &server = chip::Server::GetInstance();
  auto &window = server.GetCommissioningWindowManager();
  if (Matter.isDeviceCommissioned() || window.IsCommissioningWindowOpen() ||
      !server.GetFailSafeContext().IsFailSafeFullyDisarmed()) return;
  auto result = window.OpenBasicCommissioningWindow(chip::System::Clock::Seconds32(300),
                                                    chip::CommissioningWindowAdvertisement::kAllSupported);
  Serial.printf("Pairing renewal: %s\n", result == CHIP_NO_ERROR ? "open" : "retry pending");
}

void loop() {
  static uint32_t nextPairingCheck = 0;
  if (int32_t(millis() - nextPairingCheck) >= 0) {
    nextPairingCheck = millis() + 1000;
    maintainPairing();
  }
  static uint32_t checkSettings = 0;
  if (int32_t(millis() - checkSettings) >= 0) {
    checkSettings = millis() + 500;
    if (air.readSettings(settings)) {
      sensor.configure(settings);
      Preferences prefs;
      if (!prefs.begin("sen66") || prefs.putBytes("schedule", &settings, sizeof(settings)) != sizeof(settings))
        Serial.println("Schedule persistence failed");
      prefs.end();
    }
  }
  static uint32_t nextStatus = 0;
  if (int32_t(millis() - nextStatus) >= 0) {
    nextStatus = millis() + 15000;
    Serial.printf("JM Air Sen66 endpoint=%u Thread=%d commissioned=%d\n", air.getEndPointId(),
                  Matter.isThreadConnected(), Matter.isDeviceCommissioned());
    if (!Matter.isDeviceCommissioned()) Serial.println(Matter.getManualPairingCode());
  }
  Reading r;
  if (sensor.poll(r)) {
    bool ok = air.publish(r);
    if (isfinite(r.temperature)) ok &= temperature.setTemperature(r.temperature);
    if (isfinite(r.humidity)) ok &= humidity.setHumidity(constrain(r.humidity, 0.0f, 100.0f));
    Serial.printf("Matter update=%d PM=%.1f/%.1f/%.1f/%.1f RH=%.2f T=%.2f VOC=%.1f NOx=%.1f CO2=%.0f\n",
                  ok, r.pm1, r.pm25, r.pm4, r.pm10, r.humidity, r.temperature, r.voc, r.nox, r.co2);
  }
  delay(25);
}
