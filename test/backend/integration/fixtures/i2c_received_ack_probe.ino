#include <Arduino.h>
#include <Wire.h>
#include "soc/i2c_reg.h"
#include "soc/soc.h"

static void checkResponse(uint8_t address, bool sendData) {
  const uint32_t commands = I2C_COMD0_REG(0);
  REG_WRITE(I2C_INT_CLR_REG(0), UINT32_MAX);
  REG_WRITE(commands, 6u << 11);  // START
  REG_WRITE(commands + 4, (1u << 11) | (1u << 8) | (sendData ? 2u : 1u));
  REG_WRITE(commands + 8, 2u << 11);  // STOP
  REG_WRITE(I2C_DATA_REG(0), address << 1);
  if (sendData) REG_WRITE(I2C_DATA_REG(0), 0x40);
  REG_SET_BIT(I2C_CTR_REG(0), I2C_CONF_UPGATE);
  REG_SET_BIT(I2C_CTR_REG(0), I2C_TRANS_START);

  const uint32_t started = micros();
  const uint32_t terminal = I2C_TRANS_COMPLETE_INT_RAW | I2C_NACK_INT_RAW;
  uint32_t interrupts;
  do {
    interrupts = REG_READ(I2C_INT_RAW_REG(0));
  } while (!(interrupts & terminal) && micros() - started < 10000);
  const bool ack = REG_READ(I2C_SR_REG(0)) & I2C_RESP_REC;
  Serial.printf("I2C ACK %02X data=%d complete=%d nack=%d response=%d\n",
                address, sendData, !!(interrupts & I2C_TRANS_COMPLETE_INT_RAW),
                !!(interrupts & I2C_NACK_INT_RAW), ack);
  delay(10);
}

void setup() {
  Serial.begin(115200);
  Wire.begin(0, 2, 100000);
  Serial.println("MATRIX READY");
  checkResponse(0x3C, false);
  checkResponse(0x3D, false);
  checkResponse(0x3C, true);
}

void loop() { delay(1000); }
