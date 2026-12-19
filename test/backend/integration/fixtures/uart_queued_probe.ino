#include <Arduino.h>
#include "driver/rmt_rx.h"
#include "soc/uart_reg.h"

static QueueHandle_t received;
static rmt_symbol_word_t symbols[48];

static bool IRAM_ATTR onReceive(rmt_channel_handle_t, const rmt_rx_done_event_data_t *data, void *) {
  BaseType_t woke = pdFALSE;
  xQueueSendFromISR(received, &data->num_symbols, &woke);
  return woke == pdTRUE;
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  Serial.println("MATRIX READY");
  Serial1.begin(9600, UART_TEST_FORMAT, -1, 2);

  rmt_channel_handle_t capture;
  rmt_rx_channel_config_t config = {};
  config.gpio_num = GPIO_NUM_21;
  config.clk_src = RMT_CLK_SRC_DEFAULT;
  config.resolution_hz = 80000000;
  config.mem_block_symbols = 48;
  ESP_ERROR_CHECK(rmt_new_rx_channel(&config, &capture));
  received = xQueueCreate(1, sizeof(size_t));
  rmt_rx_event_callbacks_t callbacks = {.on_recv_done = onReceive};
  ESP_ERROR_CHECK(rmt_rx_register_event_callbacks(capture, &callbacks, nullptr));
  ESP_ERROR_CHECK(rmt_enable(capture));
  rmt_receive_config_t receive = {};
  receive.signal_range_min_ns = 10;
  receive.signal_range_max_ns = 400000;
  ESP_ERROR_CHECK(rmt_receive(capture, symbols, sizeof symbols, &receive));
  REG_WRITE(UART_FIFO_REG(1), 0x55);
  REG_WRITE(UART_FIFO_REG(1), 0x55);

  size_t count = 0;
  if (xQueueReceive(received, &count, pdMS_TO_TICKS(100)) == pdTRUE && count >= 6) {
    Serial.printf("UART QUEUED stop=%u high=%u next=%u low=%u\n",
                  symbols[4].duration1, symbols[4].level1,
                  symbols[5].duration0, !symbols[5].level0);
  } else {
    Serial.println("UART QUEUED missing");
  }
}

void loop() { delay(1000); }
