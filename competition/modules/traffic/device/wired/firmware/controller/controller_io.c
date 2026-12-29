#include "controller_io.h"
#include <stdio.h>

/* The two equal-priority IRQs form a single producer. Publish head only after
 * the complete sample is visible. Only main advances tail and formats text. */
enum { INPUT_DEPTH = 32, OUTPUT_DEPTH = 16 };
typedef enum { HELLO, GREEN_ON, RED_ON, OFF, INVALID, SENSOR_1, SENSOR_2 } event_type_t;
typedef struct {
    uint32_t tick;
    uint8_t type;
    uint8_t connection;
} event_t;
typedef struct {
    char text[CONTROLLER_LINE_SIZE];
    uint16_t length;
    uint8_t connection;
} line_t;

volatile controller_stats_t controller_stats;
static volatile event_t input[INPUT_DEPTH];
static volatile uint8_t head, tail, connection;
static uint32_t last_capture[2];
static line_t replies[OUTPUT_DEPTH];
static unsigned first, count;
static uint32_t busy_since;
static int waiting;
static enum { IDLE, PREFIX, SUFFIX } parser;

static void push(event_type_t type, uint32_t tick)
{
    if ((uint8_t)(head - tail) >= INPUT_DEPTH) {
        controller_stats.input_overflow++;
        return;
    }
    input[head % INPUT_DEPTH] = (event_t){ tick, (uint8_t)type, connection };
    head++;
}

void controller_capture(uint8_t sensor, uint32_t tick)
{
    if (sensor != 1 && sensor != 2) return;
    uint32_t *last = &last_capture[sensor - 1];
    if (tick - *last <= 200u) return;
    *last = tick;
    push(sensor == 1 ? SENSOR_1 : SENSOR_2, tick);
}

void controller_receive(const uint8_t *bytes, uint32_t length)
{
    /* A command is its two-byte prefix. Accept $H and $HELLO, including
     * fragments or several commands in one packet. Duplicate opcodes are
     * compile-time duplicate case labels. No pointer into USB RX survives. */
    for (uint32_t i = 0; i < length; ++i) {
        uint8_t byte = bytes[i];
        if (byte == '$') {
            parser = PREFIX;
        } else if (parser == PREFIX) {
            switch (byte) {
            case 'H': push(HELLO, 0); break;
            case 'G': push(GREEN_ON, 0); break;
            case 'R': push(RED_ON, 0); break;
            case 'X': push(OFF, 0); break;
            default: push(INVALID, 0); break;
            }
            parser = SUFFIX;
        } else if (byte == '\r' || byte == '\n') {
            parser = IDLE;
        } else if (parser == IDLE) {
            push(INVALID, 0);
            parser = SUFFIX;
        }
    }
}

void controller_disconnect(void)
{
    parser = IDLE;
    connection++;
}

static void process(event_t event, uint32_t now)
{
    const char *format;
    uint32_t tick = event.tick;
    switch (event.type) {
    case HELLO: format = "$HI!\n"; break;
    case GREEN_ON: controller_light(1, 0); format = "$OK G %lu!\n"; tick = now; break;
    case RED_ON: controller_light(0, 1); format = "$OK R!\n"; break;
    case OFF: controller_light(0, 0); format = "$OK X!\n"; break;
    case SENSOR_1: format = "$S 1 %lu!\n"; break;
    case SENSOR_2: format = "$S 2 %lu!\n"; break;
    default: format = "$E!\n"; break;
    }
    if (count == OUTPUT_DEPTH) {
        controller_stats.output_overflow++;
        return;
    }
    line_t *line = &replies[(first + count) % OUTPUT_DEPTH];
    int n = snprintf(line->text, sizeof(line->text), format, (unsigned long)tick);
    if (n <= 0 || n >= (int)sizeof(line->text)) {
        controller_stats.output_overflow++;
        return;
    }
    line->length = (uint16_t)n;
    line->connection = event.connection;
    ++count;
}

void controller_poll(uint32_t now)
{
    if (tail != head) {
        event_t event = input[tail % INPUT_DEPTH];
        tail++;
        if (event.connection == connection) process(event, now);
        else controller_stats.unavailable++;
    }
    if (!count) return;
    line_t *line = &replies[first];
    controller_tx_t result = line->connection == connection
        ? controller_send(line->text, line->length) : TX_UNAVAILABLE;
    if (result == TX_BUSY) {
        if (!waiting) busy_since = now;
        waiting = 1;
        if (now - busy_since < CONTROLLER_BUSY_MS) return;
        controller_stats.busy_timeout++;
    } else if (result != TX_ACCEPTED) {
        controller_stats.unavailable++;
    }
    waiting = 0;
    first = (first + 1) % OUTPUT_DEPTH;
    --count;
}
