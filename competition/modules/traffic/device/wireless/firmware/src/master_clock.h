#pragma once
#include "master_queue.h"

typedef struct {
    int started;
    int valid;
    uint16_t last_frame;
    uint32_t frames;
    uint64_t start_tick;
    uint32_t last_sof_ms;
    int32_t ppm;
} usb_clock_t;

typedef struct {
    int faulted, reported;
    uint16_t fault_seq;
    event_pl_t fault;
} master_clock_t;

void usb_clock_poll(usb_clock_t *clock);
int master_clock_check(master_clock_t *clock, master_queue_t *queue);
