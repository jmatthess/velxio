#include <Arduino.h>
#include <Wire.h>
#include "driver/rmt_rx.h"
#include "soc/i2c_reg.h"
#include "soc/pcr_reg.h"
#include "soc/soc.h"

static QueueHandle_t received;
static rmt_symbol_word_t symbols[48];

static bool IRAM_ATTR onReceive(rmt_channel_handle_t, const rmt_rx_done_event_data_t *data, void *) {
  BaseType_t woke = pdFALSE;
  size_t count = data->num_symbols;
  xQueueSendFromISR(received, &count, &woke);
  return woke == pdTRUE;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(0, 2, 100000);
  rmt_rx_channel_config_t config = {};
  config.gpio_num = GPIO_NUM_21;
  config.clk_src = RMT_CLK_SRC_DEFAULT;
  config.resolution_hz = 80000000;
  config.mem_block_symbols = 48;
  rmt_channel_handle_t capture;
  ESP_ERROR_CHECK(rmt_new_rx_channel(&config, &capture));
  received = xQueueCreate(1, sizeof(size_t));
  rmt_rx_event_callbacks_t callbacks = {};
  callbacks.on_recv_done = onReceive;
  ESP_ERROR_CHECK(rmt_rx_register_event_callbacks(capture, &callbacks, nullptr));
  ESP_ERROR_CHECK(rmt_enable(capture));
  Serial.println("MATRIX READY");

  // Select RC_FAST (17.5 MHz in this model) with divider 1. A 400-cycle
  // high phase is 1828.57 RMT ticks. Truncating each source cycle to 57 ns
  // yields 1824 ticks instead.
  REG_WRITE(PCR_I2C_SCLK_CONF_REG, (1u << 22) | (1u << 20));
  REG_WRITE(I2C_SCL_LOW_PERIOD_REG(0), 399);
  REG_WRITE(I2C_SCL_HIGH_PERIOD_REG(0), 400);
  REG_WRITE(I2C_FILTER_CFG_REG(0), 0);
  rmt_receive_config_t receive = {};
  receive.signal_range_min_ns = 10;
  receive.signal_range_max_ns = 100000;
  ESP_ERROR_CHECK(rmt_receive(capture, symbols, sizeof symbols, &receive));
  // Program a raw address probe so Wire cannot reselect XTAL at transfer start.
  REG_WRITE(I2C_COMD0_REG(0), 6u << 11);                 // START
  REG_WRITE(I2C_COMD0_REG(0) + 4, (1u << 11) | (1u << 8) | 1u);
  REG_WRITE(I2C_COMD0_REG(0) + 8, 2u << 11);             // STOP
  REG_WRITE(I2C_DATA_REG(0), 0x3C << 1);
  REG_WRITE(I2C_INT_CLR_REG(0), UINT32_MAX);
  REG_SET_BIT(I2C_CTR_REG(0), I2C_CONF_UPGATE);
  REG_SET_BIT(I2C_CTR_REG(0), I2C_TRANS_START);
  size_t count = 0;
  unsigned highs = 0, total = 0;
  if (xQueueReceive(received, &count, pdMS_TO_TICKS(200)) == pdTRUE) {
    for (size_t i = 0; i < count; ++i) {
      const auto &symbol = symbols[i];
      if (symbol.level0 && symbol.duration0 && symbol.duration0 < 2500) {
        total += symbol.duration0;
        ++highs;
      }
      if (symbol.level1 && symbol.duration1 && symbol.duration1 < 2500) {
        total += symbol.duration1;
        ++highs;
      }
    }
  }
  int nack = !!(REG_READ(I2C_INT_RAW_REG(0)) & I2C_NACK_INT_RAW);
  Serial.printf("I2C FRACTIONAL nack=%d highs=%u total=%u\n", nack, highs, total);
}
void loop() { delay(1000); }
