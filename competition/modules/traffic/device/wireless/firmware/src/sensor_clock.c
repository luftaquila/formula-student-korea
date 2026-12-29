#include "sensor_clock.h"
#include "board.h"
#include "config.h"
#include "protocol.h"

/* Correct only forward from a validated reference within the drift window. */
uint64_t ev_to_master_t(const sensor_anchor_t *anchor, uint64_t ev_tick)
{
    uint64_t mt = anchor->offset + ev_tick;
    if (anchor->skew_valid && ev_tick >= anchor->ref_tick &&
        (ev_tick - anchor->ref_tick) <= (uint64_t)SKEW_MAX_EXTRAP_MS * TICKS_PER_MS) {
        int64_t corr = (int64_t)(ev_tick - anchor->ref_tick) * anchor->skew / 1000000;
        if (corr >= 0) { mt += (uint64_t)corr; }
        else           { mt -= (uint64_t)(-corr); }
    }
    return mt;
}

uint16_t sensor_sync_age_ms(const sensor_anchor_t *anchor, uint64_t now_tick)
{
    if (!anchor->have_off || now_tick < anchor->ref_tick) { return UINT16_MAX; }
    uint64_t age = (now_tick - anchor->ref_tick) / TICKS_PER_MS;
    return age > UINT16_MAX ? UINT16_MAX : (uint16_t)age;
}

uint8_t sensor_health(const sensor_anchor_t *anchor, uint64_t now_tick)
{
    uint8_t flags = 0;
    uint16_t age = sensor_sync_age_ms(anchor, now_tick);
    if (age <= SYNC_TTL_MS) { flags |= HEALTH_SYNC_VALID; }
    if (anchor->skew_valid) { flags |= HEALTH_SKEW_VALID; }
    if (board_hfclk_xtal()) { flags |= HEALTH_CLOCK_XTAL; }
    flags |= HEALTH_CAPTURE_OK;
    return flags;
}

void sensor_clock_lost(sensor_clock_t *clock)
{
    clock->have_prev = 0;
    clock->anchor.have_off = clock->anchor.skew_valid = 0;
    clock->hist_n = clock->hist_i = 0;
}

static void update_anchor(sensor_clock_t *clock, uint64_t tx_prev)
{
    sensor_anchor_t *a = &clock->anchor;
    a->offset = tx_prev + T_AIR_REF_TICKS - clock->prev_l_rx;
    a->ref_tick = clock->prev_l_rx;
    a->have_off = 1;
    clock->beacon_gap = 0;
    clock->off_hist[clock->hist_i] = (int64_t)a->offset;
    clock->lrx_hist[clock->hist_i] = a->ref_tick;
    clock->hist_i = (clock->hist_i + 1u) % OFF_HIST;
    if (clock->hist_n < OFF_HIST) { clock->hist_n++; }
    if (clock->hist_n < 2u) return;

    unsigned newest = (clock->hist_i + OFF_HIST - 1u) % OFF_HIST;
    unsigned oldest = (clock->hist_n < OFF_HIST) ? 0u : clock->hist_i;
    int64_t doff = clock->off_hist[newest] - clock->off_hist[oldest];
    int64_t dl = (int64_t)(clock->lrx_hist[newest] - clock->lrx_hist[oldest]);
    if (dl < (int64_t)SKEW_MIN_DL_TICKS) return;
    int64_t cand = (doff * 1000000) / dl;
    /* Keep the measured value for STATUS, but gate its use for event correction. */
    a->skew = (int32_t)(cand > 32767 ? 32767 : (cand < -32768 ? -32768 : cand));
    a->skew_valid = clock->hist_n >= SKEW_MIN_SAMPLES &&
                    cand <= SKEW_CLAMP_PPM && cand >= -SKEW_CLAMP_PPM;
}

int sensor_clock_beacon(sensor_clock_t *clock, uint32_t boot_id, const beacon_pl_t *beacon, uint64_t rx_tick)
{
    int changed = !clock->have_master_session || boot_id != clock->master_boot_id;
    if (changed) {
        /* A new master restarts its timer. Only the cumulative miss count survives. */
        sensor_clock_lost(clock);
        clock->anchor = (sensor_anchor_t){0};
        clock->beacon_gap = 0;
        clock->have_master_session = 1; /* zero is a valid boot id */
        clock->master_boot_id = boot_id;
    } else if (clock->have_prev) {
        if (beacon->seq == (uint8_t)(clock->prev_seq + 1u)) {
            update_anchor(clock, beacon->m_tx_prev);
        } else {
            uint8_t miss = (uint8_t)(beacon->seq - clock->prev_seq - 1u);
            if ((uint16_t)(clock->rx_miss + miss) >= clock->rx_miss) { clock->rx_miss += miss; }
            clock->beacon_gap = miss;
        }
    }
    clock->prev_l_rx = rx_tick;
    clock->prev_seq = beacon->seq;
    clock->have_prev = 1;
    return changed;
}
