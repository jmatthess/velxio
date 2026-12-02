#include <Arduino.h>
#include "esp_timer.h"
#include "soc/pcr_reg.h"
#include "soc/uart_reg.h"

void setup() {
  Serial.begin(115200);
  delay(1500);
  Serial.println("MATRIX READY");
  Serial1.begin(9600, SERIAL_8N1, -1, 2);
  pinMode(21, INPUT);
  REG_WRITE(UART_INT_CLR_REG(1), UART_TX_DONE_INT_CLR);
  REG_WRITE(UART_FIFO_REG(1), 0x55);
  REG_CLR_BIT(PCR_UART1_SCLK_CONF_REG, PCR_UART1_SCLK_EN);
  const int64_t until = esp_timer_get_time() + 3000;
  bool heldLow = true;
  while (esp_timer_get_time() < until) {
    heldLow &= digitalRead(21) == LOW;
  }
  bool doneWhileGated = REG_READ(UART_INT_RAW_REG(1)) & UART_TX_DONE_INT_RAW;
  REG_SET_BIT(PCR_UART1_SCLK_CONF_REG, PCR_UART1_SCLK_EN);
  const int64_t resumed = esp_timer_get_time();
  while (!(REG_READ(UART_INT_RAW_REG(1)) & UART_TX_DONE_INT_RAW) &&
         esp_timer_get_time() - resumed < 5000) {}
  Serial.printf("UART GATE held=%d early=%d done=%d\n", heldLow, doneWhileGated,
                !!(REG_READ(UART_INT_RAW_REG(1)) & UART_TX_DONE_INT_RAW));
}

void loop() { delay(1000); }
