#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/usb_serial_jtag.h"
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

// Seeed Studio XIAO header pins, indexed by the printed D number.
static const gpio_num_t header_pins[] = {
#if CONFIG_IDF_TARGET_ESP32S3
    GPIO_NUM_1, GPIO_NUM_2, GPIO_NUM_3, GPIO_NUM_4, GPIO_NUM_5, GPIO_NUM_6,
    GPIO_NUM_43, GPIO_NUM_44, GPIO_NUM_7, GPIO_NUM_8, GPIO_NUM_9,
#elif CONFIG_IDF_TARGET_ESP32C6
    GPIO_NUM_0, GPIO_NUM_1, GPIO_NUM_2, GPIO_NUM_21, GPIO_NUM_22, GPIO_NUM_23,
    GPIO_NUM_16, GPIO_NUM_17, GPIO_NUM_19, GPIO_NUM_20, GPIO_NUM_18,
#else
#error "The pin test supports the XIAO ESP32-S3 and XIAO ESP32-C6."
#endif
};
enum { pin_count = sizeof(header_pins) / sizeof(header_pins[0]) };

// What the v3 wiring puts on each pin. Every pin is watched, so a button on
// the wrong pin still shows up.
static const char *const expected[] = {
    "power button", "strip data", "event button", "power light", "mode light", "event light",
    "unused", "piezo", "mode button", "gauge SCL", "gauge SDA",
};
_Static_assert(sizeof(expected) / sizeof(expected[0]) == pin_count, "one name per pin");

static unsigned read_high_pins(void)
{
    unsigned levels = 0;
    for (unsigned pin = 0; pin < pin_count; ++pin) {
        levels |= (unsigned)gpio_get_level(header_pins[pin]) << pin;
    }
    return levels;
}

static unsigned read_with_pull(gpio_pull_mode_t pull)
{
    for (unsigned pin = 0; pin < pin_count; ++pin) {
        ESP_ERROR_CHECK(gpio_set_pull_mode(header_pins[pin], pull));
    }
    vTaskDelay(pdMS_TO_TICKS(30));
    return read_high_pins();
}

static unsigned probe_pin(unsigned pin)
{
    gpio_num_t gpio = header_pins[pin];
    ESP_ERROR_CHECK(gpio_set_level(gpio, 0));
    // Open drain can only sink current. Every other pin stays an input.
    ESP_ERROR_CHECK(gpio_set_direction(gpio, GPIO_MODE_INPUT_OUTPUT_OD));
    vTaskDelay(pdMS_TO_TICKS(20));

    unsigned levels = read_high_pins();
    ESP_ERROR_CHECK(gpio_set_direction(gpio, GPIO_MODE_INPUT));
    vTaskDelay(pdMS_TO_TICKS(20));
    return levels;
}

// The MAX17048 fuel gauge: SCL on D9, SDA on D10, powered by the battery.
enum { gauge_scl = 9, gauge_sda = 10, gauge_address = 0x36 };

// Lists every I2C device that answers with this wiring; true if the gauge does.
static bool find_gauge(unsigned sda, unsigned scl)
{
    const i2c_master_bus_config_t config = {
        .i2c_port = -1,
        .sda_io_num = header_pins[sda],
        .scl_io_num = header_pins[scl],
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    i2c_master_bus_handle_t bus;
    ESP_ERROR_CHECK(i2c_new_master_bus(&config, &bus));
    bool found = false;
    for (unsigned address = 0x08; address < 0x78; ++address) {
        if (i2c_master_probe(bus, address, 20) == ESP_OK) {
            printf("I2C device 0x%02X answers with SDA D%u, SCL D%u.\n", address, sda, scl);
            found |= address == gauge_address;
        }
    }
    ESP_ERROR_CHECK(i2c_del_master_bus(bus));
    const unsigned used[] = {sda, scl};
    for (unsigned index = 0; index < 2; ++index) {
        gpio_num_t gpio = header_pins[used[index]];
        ESP_ERROR_CHECK(gpio_reset_pin(gpio));
        ESP_ERROR_CHECK(gpio_set_direction(gpio, GPIO_MODE_INPUT));
        ESP_ERROR_CHECK(gpio_set_pull_mode(gpio, GPIO_PULLUP_ONLY));
    }
    return found;
}

static void check_gauge(void)
{
    if (find_gauge(gauge_sda, gauge_scl)) {
        puts("Battery gauge: found.");
    } else if (find_gauge(gauge_scl, gauge_sda)) {
        puts("Battery gauge: found with SDA and SCL exchanged.");
    } else {
        puts("Battery gauge: no answer. It needs the battery connected, not just USB.");
    }
}

static void run_scan(void)
{
    puts("RAILTEST start");
    unsigned pull_down = read_with_pull(GPIO_PULLDOWN_ONLY);
    unsigned pull_up = read_with_pull(GPIO_PULLUP_ONLY);
    unsigned changes[pin_count] = {0};
    bool flagged = false;
    for (unsigned pin = 0; pin < pin_count; ++pin) {
        unsigned bit = 1U << pin;
        if (pull_down & bit) {
            printf("D%u stays HIGH with a pull-down. Check for a connection to power.\n", pin);
        } else if (!(pull_up & bit)) {
            printf("D%u stays LOW with a pull-up. Check for a connection to ground.\n", pin);
        } else {
            unsigned driven = probe_pin(pin);
            if (!(driven & bit)) {
                changes[pin] = pull_up & ~driven & ~bit;
                continue;
            }
            printf("D%u did not read LOW when driven. Check this pin.\n", pin);
        }
        flagged = true;
    }

    for (unsigned first = 0; first < pin_count; ++first) {
        for (unsigned second = first + 1; second < pin_count; ++second) {
            bool second_follows = changes[first] & (1U << second);
            bool first_follows = changes[second] & (1U << first);
            if (second_follows || first_follows) {
                printf("Possible bridge D%u-D%u (%s).\n", first, second,
                       second_follows && first_follows ? "both directions" : "one direction");
                flagged = true;
            }
        }
    }

    check_gauge();
    puts(flagged ? "Result: check the pins listed above." : "Result: all D0-D10 pins tested separately.");
    puts("RAILTEST end");
    fflush(stdout);
}

void app_main(void)
{
    uint64_t pin_mask = 0;
    for (unsigned pin = 0; pin < pin_count; ++pin) {
        pin_mask |= UINT64_C(1) << header_pins[pin];
    }
    const gpio_config_t inputs = {
        .pin_bit_mask = pin_mask,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&inputs));

    const usb_serial_jtag_driver_config_t usb = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&usb));
    vTaskDelay(pdMS_TO_TICKS(1000));
    run_scan();

    puts("LIVE press buttons: D0 power, D2 event, D8 mode (all pins are watched)");
    int stable_level[pin_count];
    int previous_sample[pin_count];
    for (unsigned pin = 0; pin < pin_count; ++pin) {
        stable_level[pin] = gpio_get_level(header_pins[pin]);
        previous_sample[pin] = stable_level[pin];
    }
    for (;;) {
        uint8_t command;
        if (usb_serial_jtag_read_bytes(&command, 1, pdMS_TO_TICKS(20)) == 1 && command == 't') {
            run_scan();
        }
        for (unsigned pin = 0; pin < pin_count; ++pin) {
            int sample = gpio_get_level(header_pins[pin]);
            if (sample == previous_sample[pin] && sample != stable_level[pin]) {
                stable_level[pin] = sample;
                printf("LIVE D%u (%s) %s\n", pin, expected[pin], sample == 0 ? "down" : "up");
            }
            previous_sample[pin] = sample;
        }
    }
}
