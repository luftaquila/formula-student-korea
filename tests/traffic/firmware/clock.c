#include <assert.h>
#include "sensor_clock.h"
#include "master_nodes.h"
#include "proto_usb.h"
#include "board.h"

static uint32_t ms;
uint32_t board_millis(void) { return ms; }

int main(void)
{
    sensor_clock_t clock = {0};
    const uint64_t second = TICKS_PER_MS * 1000u;
    for (int i = 0; i < 14; i++) {
        beacon_pl_t b = { .seq = (uint8_t)(254 + i), .m_tx_prev = second * i + 320 * i };
        assert(sensor_clock_beacon(&clock, 0, &b, second * (i + 1)) == (i == 0));
    }
    assert(clock.anchor.skew_valid && clock.anchor.skew == 20 && clock.rx_miss == 0);
    assert(ev_to_master_t(&clock.anchor, second * 14) == second * 14 + 320 * 14 + T_AIR_REF_TICKS);
    beacon_pl_t gap = { .seq = (uint8_t)(clock.prev_seq + 3) };
    assert(!sensor_clock_beacon(&clock, 0, &gap, second * 17));
    assert(clock.beacon_gap == 2 && clock.anchor.skew_valid);
    assert(sensor_clock_beacon(&clock, 1, &gap, second * 18));
    assert(!clock.anchor.have_off && !clock.anchor.skew_valid && !clock.beacon_gap && clock.rx_miss == 2);
    sensor_clock_lost(&clock);
    assert(!clock.have_prev && !clock.hist_n);

    node_stat_t nodes[MAX_NODES] = {0};
    status_pl_t status = { .seq = 255, .rx_miss = 1 };
    for (unsigned i = 0; i < MAX_NODES; i++) {
        node_stat_t *node = node_find_or_add(nodes, 10 + i);
        assert(node && !node->seen);
        node_apply_status(node, &status, -45, 8, ms);
    }
    assert(node_count_seen(nodes) == MAX_NODES && !node_find_or_add(nodes, 9));
    status.seq = 1;
    node_apply_status(&nodes[0], &status, -43, 5, 1);
    assert(nodes[0].status_miss == 1 && nodes[0].rx_miss == 1);
    ms = 15001;
    node_stat_t *fresh = node_find_or_add(nodes, 9);
    assert(fresh && fresh->id == 9 && !fresh->have_status && !fresh->seen && !fresh->status_miss);
    assert(nodes[0].id == 10 && link_state_of(ms, &nodes[0]) == PU_STATE_STALE);
    return 0;
}
