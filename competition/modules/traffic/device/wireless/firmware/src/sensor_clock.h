#pragma once
#include "protocol.h"
#include <stdint.h>

#define OFF_HIST 8u

typedef struct {
    uint64_t offset, ref_tick;
    int32_t skew;
    int have_off, skew_valid;
} sensor_anchor_t;

typedef struct {
    sensor_anchor_t anchor;
    int64_t off_hist[OFF_HIST];
    uint64_t lrx_hist[OFF_HIST];
    unsigned hist_n, hist_i;
    uint32_t master_boot_id;
    int have_master_session, have_prev;
    uint64_t prev_l_rx;
    uint8_t prev_seq;
    uint16_t rx_miss, beacon_gap;
} sensor_clock_t;

/* Returns true on first contact or a change of master session. */
int sensor_clock_beacon(sensor_clock_t *clock, uint32_t boot_id, const beacon_pl_t *beacon, uint64_t rx_tick);
void sensor_clock_lost(sensor_clock_t *clock);

uint64_t ev_to_master_t(const sensor_anchor_t *anchor, uint64_t ev_tick);
uint16_t sensor_sync_age_ms(const sensor_anchor_t *anchor, uint64_t now_tick);
uint8_t sensor_health(const sensor_anchor_t *anchor, uint64_t now_tick);
