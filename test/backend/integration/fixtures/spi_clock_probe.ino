// Existing C6 jumpers: MOSI GPIO0 -> MISO GPIO1, SCLK GPIO2 -> RMT GPIO21.
// IDF leaves PLL_F80M selected; the same Arduino divider then gives 8 MHz.
#include <Arduino.h>
#include <SPI.h>
#include "driver/spi_master.h"
#include "driver/rmt_rx.h"

static rmt_channel_handle_t capture;
static QueueHandle_t received;
static rmt_symbol_word_t symbols[64];

static bool IRAM_ATTR onReceive(rmt_channel_handle_t, const rmt_rx_done_event_data_t *data, void *) {
  BaseType_t woke = pdFALSE;
  size_t count = data->num_symbols;
  xQueueSendFromISR(received, &count, &woke);
  return woke == pdTRUE;
}

static void selectPllClock() {
  spi_bus_config_t bus = {};
  bus.mosi_io_num = 0; bus.miso_io_num = 1; bus.sclk_io_num = 2;
  bus.quadwp_io_num = -1; bus.quadhd_io_num = -1;
  ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_DISABLED));
  spi_device_interface_config_t config = {};
  config.clock_speed_hz = 10000000; config.spics_io_num = 22; config.queue_size = 1;
  spi_device_handle_t device;
  ESP_ERROR_CHECK(spi_bus_add_device(SPI2_HOST, &config, &device));
  uint8_t data = 0x55;
  spi_transaction_t transaction = {};
  transaction.length = 8; transaction.tx_buffer = &data;
  ESP_ERROR_CHECK(spi_device_polling_transmit(device, &transaction));
  ESP_ERROR_CHECK(spi_bus_remove_device(device));
  ESP_ERROR_CHECK(spi_bus_free(SPI2_HOST));
}

static void measure(int run) {
  SPI.begin(2, 1, 0, -1);
  SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  uint8_t bytes[32];
  for (unsigned i = 0; i < sizeof bytes; ++i) bytes[i] = i ^ 0xA5;
  SPI.transfer(bytes, sizeof bytes);
  unsigned mismatches = 0;
  for (unsigned i = 0; i < sizeof bytes; ++i) mismatches += bytes[i] != (i ^ 0xA5);
  xQueueReset(received);
  memset(symbols, 0, sizeof symbols);
  rmt_receive_config_t receive = {};
  receive.signal_range_min_ns = 10; receive.signal_range_max_ns = 3000;
  ESP_ERROR_CHECK(rmt_receive(capture, symbols, sizeof symbols, &receive));
  uint8_t two[] = {0x55, 0x55};
  SPI.transfer(two, sizeof two);
  size_t count = 0;
  unsigned hmin = 99999, hmax = 0, lmin = 99999, lmax = 0, levels = 0;
  if (xQueueReceive(received, &count, pdMS_TO_TICKS(100)) == pdTRUE) {
    for (size_t i = 0; i < count; ++i) for (int half = 0; half < 2; ++half) {
      unsigned duration = half ? symbols[i].duration1 : symbols[i].duration0;
      bool level = half ? symbols[i].level1 : symbols[i].level0;
      if (!duration) continue;
      ++levels;
      if (i == count - 1 && (half || !symbols[i].duration1)) continue;
      if (level) { hmin = min(hmin, duration); hmax = max(hmax, duration); }
      else { lmin = min(lmin, duration); lmax = max(lmax, duration); }
    }
  }
  SPI.endTransaction(); SPI.end();
  Serial.printf("SPI CLOCK run=%d hz=%u hmin=%u hmax=%u lmin=%u lmax=%u levels=%u mismatches=%u\n",
                run, 80000000 / (hmin + lmin), hmin, hmax, lmin, lmax, levels, mismatches);
}

void setup() {
  Serial.begin(115200); delay(1500);
  Serial.println("MATRIX READY");
  rmt_rx_channel_config_t config = {};
  config.gpio_num = GPIO_NUM_21; config.clk_src = RMT_CLK_SRC_DEFAULT;
  config.resolution_hz = 80000000; config.mem_block_symbols = 48;
  ESP_ERROR_CHECK(rmt_new_rx_channel(&config, &capture));
  received = xQueueCreate(4, sizeof(size_t));
  rmt_rx_event_callbacks_t callbacks = {.on_recv_done = onReceive};
  ESP_ERROR_CHECK(rmt_rx_register_event_callbacks(capture, &callbacks, nullptr));
  ESP_ERROR_CHECK(rmt_enable(capture));
  for (int run = 0; run < 3; ++run) { measure(run); selectPllClock(); }
}
void loop() { delay(1000); }
