#include <Arduino.h>
#include <SPI.h>
#include "esp_rom_gpio.h"
#include "soc/spi_reg.h"
#include "soc/soc.h"

volatile unsigned clockEdges = 0, csEdges = 0;
void IRAM_ATTR onClock() { ++clockEdges; }
void IRAM_ATTR onCs() { ++csEdges; }

void setup() {
  Serial.begin(115200);
  pinMode(3, INPUT);
  pinMode(4, INPUT);
  attachInterrupt(3, onClock, CHANGE);
  attachInterrupt(4, onCs, CHANGE);
  pinMode(2, OUTPUT);
  digitalWrite(2, LOW);
  delay(2);
  clockEdges = 0;
  for (int i = 0; i < 2; ++i) {
    digitalWrite(2, HIGH); delayMicroseconds(100);
    digitalWrite(2, LOW); delayMicroseconds(100);
  }
  delay(2);
  Serial.println("MATRIX READY");
  Serial.printf("SPI PAD GPIO edges=%u\n", clockEdges);

  SPI.begin(2, 1, 0, 7);
  SPI.setHwCs(true);
  for (int mode = 0; mode < 4; ++mode) {
    SPI.beginTransaction(SPISettings(10000, MSBFIRST, mode));
    // Settle the selected polarity before counting one complete transfer.
    SPI.transfer(0);
    delay(2);
    clockEdges = csEdges = 0;
    uint8_t tx[] = {0x96, 0x3c, 0xa5, 0x81}, rx[4] = {};
    SPI.transferBytes(tx, rx, sizeof tx);
    delay(2);
    unsigned mismatch = 0;
    for (unsigned i = 0; i < sizeof tx; ++i) mismatch += tx[i] != rx[i];
    Serial.printf("SPI PAD mode=%d clk_edges=%u cs_edges=%u idle=%d cs=%d mismatches=%u\n",
                  mode, clockEdges, csEdges, digitalRead(3), digitalRead(4), mismatch);
    SPI.endTransaction();
  }
  for (int cs = 0; cs < 6; ++cs) {
    for (int polarity = 0; polarity < 2; ++polarity) {
      SPI.beginTransaction(SPISettings(10000, MSBFIRST, SPI_MODE0));
#if CONFIG_IDF_TARGET_ESP32C3
      int signal = 68 + cs;
#else
      int signal = cs == 0 ? 68 : 100 + cs;
#endif
      esp_rom_gpio_connect_out_signal(7, signal, false, false);
      uint32_t misc = REG_READ(SPI_MISC_REG(2));
      misc = (misc | 0x3f) & ~(1u << cs);
      misc &= ~(0x3fu << 7);
      if (polarity) misc |= 1u << (7 + cs);
      REG_WRITE(SPI_MISC_REG(2), misc);
      SPI.transfer(0); delay(2);
      clockEdges = csEdges = 0;
      uint8_t tx[] = {0x96, 0x3c, 0xa5, 0x81}, rx[4] = {};
      SPI.transferBytes(tx, rx, sizeof tx); delay(2);
      unsigned mismatch = 0;
      for (unsigned i = 0; i < sizeof tx; ++i) mismatch += tx[i] != rx[i];
      Serial.printf("SPI CS index=%d polarity=%d clk_edges=%u cs_edges=%u cs=%d mismatches=%u\n",
                    cs, polarity, clockEdges, csEdges, digitalRead(4), mismatch);
      SPI.endTransaction();
    }
  }
  Serial.println("SPI PAD DONE");
}

void loop() { delay(1000); }
