#include <Arduino.h>
#include <SPI.h>
#include "soc/spi_reg.h"
#include "soc/soc.h"

volatile unsigned edges = 0;
void IRAM_ATTR onCs() { ++edges; }

void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT);
  attachInterrupt(4, onCs, CHANGE);
  SPI.begin(2, 1, 0, 7);
  SPI.setHwCs(true);
  SPI.beginTransaction(SPISettings(10000, MSBFIRST, SPI_MODE0));
  delay(2);
  Serial.println("MATRIX READY");
  for (int keep = 1; keep >= 0; --keep) {
    uint32_t misc = REG_READ(SPI_MISC_REG(2));
    misc = keep ? misc | (1u << 30) : misc & ~(1u << 30);
    REG_WRITE(SPI_MISC_REG(2), misc);
    uint8_t tx[4], rx[4] = {};
    for (int i = 0; i < 4; ++i) tx[i] = 0x11 * (i + 1 + 4 * (1 - keep));
    edges = 0;
    SPI.transferBytes(tx, rx, sizeof tx); delay(2);
    Serial.printf("SPI HOLD keep=%d cs_edges=%u cs=%d rx=%02X%02X%02X%02X\n",
                  keep, edges, digitalRead(4), rx[0], rx[1], rx[2], rx[3]);
  }
  SPI.endTransaction();
  Serial.println("SPI HOLD DONE");
}

void loop() { delay(1000); }
