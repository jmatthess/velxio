#pragma once

#include <Arduino.h>
#include <Wire.h>
#include <math.h>

struct Reading {
  float pm1, pm25, pm4, pm10, humidity, temperature, voc, nox, co2;
};

struct Schedule {
  uint16_t seconds = 10;
  uint16_t samples = 6;
  bool valid() const { return seconds >= 1 && seconds <= 300 && samples >= 1 && samples <= 900; }
};

class Sen66 {
  struct Mean {
    float sum = 0;
    uint16_t count = 0;

    void add(float value) {
      sum += value;
      ++count;
    }

    float value() const { return count ? sum / count : NAN; }
  };

  enum class Phase { Start, Sample, Ready, Receive };
  static constexpr uint8_t address = 0x6B;
  Schedule schedule;
  Phase phase = Phase::Start;
  uint32_t due = 0;
  uint32_t sampleTime = 0;
  Mean means[9]{};
  uint16_t samples = 0;
  uint8_t failures = 0;
  bool first = true;

  static bool command(uint16_t code) {
    Wire.beginTransmission(address);
    Wire.write(uint8_t(code >> 8));
    Wire.write(uint8_t(code));
    return Wire.endTransmission() == 0;
  }

  static uint8_t checksum(uint16_t word) {
    uint8_t crc = 0xFF;
    for (int shift = 8; shift >= 0; shift -= 8) {
      crc ^= uint8_t(word >> shift);
      for (int bit = 0; bit < 8; ++bit)
        crc = uint8_t((crc << 1) ^ ((crc & 0x80) ? 0x31 : 0));
    }
    return crc;
  }

  bool receive() {
    if (Wire.requestFrom(address, size_t(27)) != 27) return false;
    uint16_t raw[9];
    for (auto &word : raw) {
      word = uint16_t(Wire.read()) << 8;
      word |= Wire.read();
      if (checksum(word) != Wire.read()) return false;
    }
    for (int i = 0; i < 4; ++i)
      if (raw[i] != 0xFFFF) means[i].add(raw[i] / 10.0f);
    if (raw[4] != 0x7FFF) means[4].add(int16_t(raw[4]) / 100.0f);
    if (raw[5] != 0x7FFF) means[5].add(int16_t(raw[5]) / 200.0f);
    for (int i = 6; i <= 7; ++i)
      if (raw[i] > 0 && raw[i] < 0x7FFF) means[i].add(raw[i] / 10.0f);
    if (raw[8] > 0 && raw[8] != 0xFFFF) means[8].add(raw[8]);
    return true;
  }

  void restart() {
    command(0x0104);
    phase = Phase::Start;
    due = millis() + 1500;
    samples = 0;
    failures = 0;
    for (auto &mean : means) mean = {};
    first = true;
  }

  void retry() {
    if (++failures >= 3) {
      restart();
      return;
    }
    phase = Phase::Sample;
    due = millis() + 2000;
  }

public:
  void configure(Schedule next) {
    if (!next.valid()) return;
    schedule = next;
    samples = 0;
    for (auto &mean : means) mean = {};
    if (!first && phase == Phase::Sample) due = sampleTime + schedule.seconds * 1000UL;
  }

  void begin() {
    Wire.begin(18, 20, 100000);
    restart();
  }

  bool poll(Reading &result) {
    const uint32_t now = millis();
    if (int32_t(now - due) < 0) return false;
    if (phase == Phase::Start) {
      if (command(0x0021)) phase = Phase::Sample;
      due = now + 15000;
      return false;
    }
    if (phase == Phase::Sample) {
      if (!command(0x0202)) {
        retry();
        return false;
      }
      phase = Phase::Ready;
      due = millis() + 20;
      return false;
    }
    if (phase == Phase::Ready) {
      if (Wire.requestFrom(address, size_t(3)) != 3) {
        retry();
        return false;
      }
      uint16_t ready = uint16_t(Wire.read()) << 8;
      ready |= Wire.read();
      if (checksum(ready) != Wire.read()) {
        retry();
        return false;
      }
      if (!(ready & 1)) {
        phase = Phase::Sample;
        due = now + 100;
        return false;
      }
      if (!command(0x0300)) {
        retry();
        return false;
      }
      sampleTime = now;
      phase = Phase::Receive;
      due = millis() + 20;
      return false;
    }
    if (!receive()) {
      retry();
      return false;
    }
    failures = 0;
    phase = Phase::Sample;
    if (first) {
      bool valid = false;
      for (const auto &mean : means) valid |= mean.count != 0;
      if (!valid) {
        due = now + 2000;
        return false;
      }
    }
    due = sampleTime + schedule.seconds * 1000UL;
    if (++samples < schedule.samples && !first) return false;
    result = {means[0].value(), means[1].value(), means[2].value(),
              means[3].value(), means[4].value(), means[5].value(),
              means[6].value(), means[7].value(), means[8].value()};
    samples = 0;
    first = false;
    for (auto &mean : means) mean = {};
    return true;
  }
};
