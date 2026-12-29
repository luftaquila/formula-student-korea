#pragma once
#include "config.h"
#include "protocol.h"
#include "secure.h"

typedef struct {
    int      used;         /* registry entry in use */
    uint32_t id;           /* the sensor's 32-bit id (low word of its chip id) */
    int      seen;
    uint8_t  last_status_seq; int have_status; uint16_t status_miss;
    uint32_t last_status_ms;
    float    rssi, snr;
    int64_t  offset_tick;
    int32_t  skew_ppm;
    uint16_t rx_miss, beacon_gap;
    uint16_t sync_age_ms;
    uint16_t capture_overflow;
    uint16_t event_drop;
    uint8_t  health_flags;
    uint16_t batt_mv;
    int16_t  temp_c10;
    uint32_t last_lat_ms;
    int      last_state;
    sec_replay_t rx;   /* per-sensor replay window (EVENT + STATUS uplinks) */
    uint32_t sec_drop; /* authenticated-but-rejected packets from this sensor
                        * (replay / freshness / session-binding) — observability */
} node_stat_t;

int node_count_seen(const node_stat_t nodes[MAX_NODES]);
int link_state_of(uint32_t now, const node_stat_t *node);
node_stat_t *node_find_or_add(node_stat_t nodes[MAX_NODES], uint32_t id);
void node_apply_status(node_stat_t *node, const status_pl_t *status, float rssi, float snr, uint32_t now);
