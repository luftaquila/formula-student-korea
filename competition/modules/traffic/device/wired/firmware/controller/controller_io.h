#ifndef CONTROLLER_IO_H
#define CONTROLLER_IO_H

#include <stdint.h>

enum { CONTROLLER_BUSY_MS = 250, CONTROLLER_LINE_SIZE = 24 };
typedef enum { TX_ACCEPTED, TX_BUSY, TX_UNAVAILABLE } controller_tx_t;
typedef struct {
    uint32_t input_overflow;
    uint32_t output_overflow;
    uint32_t busy_timeout;
    uint32_t unavailable;
} controller_stats_t;

extern volatile controller_stats_t controller_stats;

/* EXTI and USB callbacks run at the same, non-preempting priority. */
void controller_capture(uint8_t sensor, uint32_t tick);
void controller_receive(const uint8_t *bytes, uint32_t length);
void controller_disconnect(void);

/* Main loop only. The transport copies a line before returning TX_ACCEPTED. */
void controller_poll(uint32_t now);
void controller_light(int green, int red);
controller_tx_t controller_send(const char *line, uint16_t length);

#endif
