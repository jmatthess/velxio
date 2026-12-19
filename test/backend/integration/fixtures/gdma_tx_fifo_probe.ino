#include <Arduino.h>
#include "esp_rom_sys.h"
#include "soc/gdma_reg.h"
#include "soc/pcr_reg.h"
#include "soc/soc.h"

static uint32_t descriptor[3] __attribute__((aligned(16)));
static uint32_t payload[64] __attribute__((aligned(16)));

void setup()
{
    Serial.begin(115200);
    Serial.println("MATRIX READY");
    REG_SET_BIT(PCR_GDMA_CONF_REG, PCR_GDMA_CLK_EN);
    REG_SET_BIT(PCR_GDMA_CONF_REG, PCR_GDMA_RST_EN);
    REG_CLR_BIT(PCR_GDMA_CONF_REG, PCR_GDMA_RST_EN);
    const unsigned lengths[] = {0, 1, 2, 3, 4, 16, 23, 24, 25, 128};
    const unsigned stride = GDMA_OUT_CONF0_CH1_REG - GDMA_OUT_CONF0_CH0_REG;
    for (unsigned channel = 0; channel < 3; ++channel) {
        const unsigned offset = channel * stride;
        REG_WRITE(GDMA_OUT_PERI_SEL_CH0_REG + offset, 0); // SPI2 TX remains idle.
        for (unsigned length : lengths) {
            REG_SET_BIT(GDMA_OUT_CONF0_CH0_REG + offset, GDMA_OUT_RST_CH0);
            REG_CLR_BIT(GDMA_OUT_CONF0_CH0_REG + offset, GDMA_OUT_RST_CH0);
            descriptor[0] = (1u << 31) | (1u << 30) | (length << 12) | length;
            descriptor[1] = (uintptr_t)payload;
            descriptor[2] = 0;
            __asm__ volatile("fence rw,rw" ::: "memory");
            if (length) {
                REG_WRITE(GDMA_OUT_LINK_CH0_REG + offset,
                          ((uintptr_t)descriptor & GDMA_OUTLINK_ADDR_CH0_M) | GDMA_OUTLINK_START_CH0);
            }
            esp_rom_delay_us(100);
            Serial.printf("GDMA FIFO %u %u %02lX\n", channel, length,
                          (unsigned long)REG_READ(GDMA_OUTFIFO_STATUS_CH0_REG + offset));
        }
    }
}

void loop() { delay(1000); }
