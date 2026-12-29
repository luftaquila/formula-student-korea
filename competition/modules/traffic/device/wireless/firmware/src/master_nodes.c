#include "master_nodes.h"
#include "board.h"
#include "proto_usb.h"
#include <stddef.h>

int node_count_seen(const node_stat_t nodes[MAX_NODES])
{
    int c = 0;
    for (unsigned i = 0; i < MAX_NODES; i++) { if (nodes[i].used && nodes[i].seen) { c++; } }
    return c;
}

int link_state_of(uint32_t now, const node_stat_t *s)
{
    if (!s->have_status) { return PU_STATE_LOST; }
    uint32_t age = now - s->last_status_ms;
    /* STATUS arrives every STATUS_PERIOD_S; with beacon-anchored STATUS it should
     * not be missed, so keep this tight — one missed STATUS already means something
     * is wrong and should surface, not be hidden behind a lenient window. */
    if (age <= 2u * STATUS_PERIOD_S * 1000u) { return PU_STATE_OK; }
    if (age <= 15000u) { return PU_STATE_STALE; }
    return PU_STATE_LOST;
}

/* Find this sender's registry entry, or claim one for it (auto-registration):
 * an unused entry, else one whose sensor has gone LOST. Returns NULL if all
 * MAX_NODES entries are live sensors. An entry claimed for a NEW id is wiped so
 * the newcomer isn't rejected by the previous occupant's replay window. */
node_stat_t *node_find_or_add(node_stat_t nodes[MAX_NODES], uint32_t id)
{
    for (unsigned i = 0; i < MAX_NODES; i++) {
        if (nodes[i].used && nodes[i].id == id) { return &nodes[i]; }
    }
    int slot = -1;
    for (unsigned i = 0; i < MAX_NODES; i++) { if (!nodes[i].used) { slot = (int)i; break; } }
    if (slot < 0) {
        uint32_t now = board_millis();
        for (unsigned i = 0; i < MAX_NODES; i++) {
            if (link_state_of(now, &nodes[i]) == PU_STATE_LOST) { slot = (int)i; break; }
        }
    }
    if (slot < 0) { return NULL; } /* registry full of live sensors */
    node_stat_t fresh = {0};
    fresh.last_state = -1;
    fresh.used = 1;
    fresh.id = id;
    nodes[slot] = fresh;
    return &nodes[slot];
}

void node_apply_status(node_stat_t *ns, const status_pl_t *status, float rssi, float snr, uint32_t now)
{
    if (ns->have_status) {
        uint8_t d = (uint8_t)(status->seq - ns->last_status_seq);
        if (d > 1u) { ns->status_miss += (uint16_t)(d - 1u); }
    }
    ns->have_status = 1;
    ns->last_status_seq = status->seq;
    ns->seen = 1;
    ns->rssi = rssi;
    ns->snr = snr;
    ns->last_status_ms = now;
    ns->offset_tick = status->offset_tick;
    ns->skew_ppm = status->skew_ppm;
    ns->rx_miss = status->rx_miss;
    ns->beacon_gap = status->beacon_gap;
    ns->sync_age_ms = status->sync_age_ms;
    ns->capture_overflow = status->capture_overflow;
    ns->event_drop = status->event_drop;
    ns->health_flags = status->flags;
    ns->batt_mv = status->batt_mv;
    ns->temp_c10 = status->temp_c10;
}
