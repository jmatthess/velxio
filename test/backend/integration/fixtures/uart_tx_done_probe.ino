#include <Arduino.h>
#include "esp_timer.h"
#include "soc/pcr_reg.h"
#include "soc/uart_reg.h"

static int64_t elapsed(unsigned fraction) {
  REG_WRITE(UART_CLKDIV_SYNC_REG(1), 128 | (fraction << 20));
  REG_WRITE(UART_REG_UPDATE_REG(1), UART_REG_UPDATE);
  while (REG_READ(UART_REG_UPDATE_REG(1)) & UART_REG_UPDATE) {}
  REG_WRITE(UART_INT_CLR_REG(1), UART_TX_DONE_INT_CLR);
  const int64_t start = esp_timer_get_time();
  REG_WRITE(UART_FIFO_REG(1), 0x55);
  while (!(REG_READ(UART_INT_RAW_REG(1)) & UART_TX_DONE_INT_RAW)) {
    if (esp_timer_get_time() - start > 20000) return -1;
  }
  return esp_timer_get_time() - start;
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  Serial.println("MATRIX READY");
  Serial1.begin(9600, SERIAL_8N1, -1, 2);
  REG_WRITE(PCR_UART1_SCLK_CONF_REG, 0x7ff000); // 40 MHz XTAL divided by 256
  int64_t base = 20000, fractional = 20000;
  for (int i = 0; i < 8; ++i) {
    const int64_t a = elapsed(0);
    const int64_t b = elapsed(6);
    if (a < 0 || b < 0) {
      Serial.println("UART DONE timeout");
      return;
    }
    base = min(base, a);
    fractional = min(fractional, b);
  }
  Serial.printf("UART DONE delta=%lld\n", (long long)(fractional - base));
}

void loop() { delay(1000); }
