#include "roles.h"
#include "sensor_queue.h"
#include "sensor_clock.h"
#include "board.h"
#include "radio.h"
#include "usb.h"
#include "capture.h"
#include "proto_usb.h"
#include "node_id.h"
#include "meas.h"

/* Fire-and-forget diagnostics uplink. The LBT sense just before TX turns a near-
 * overlap with another sensor's STATUS into a short deferral rather than a
 * collision (DESIGN §2.8). */
static void sensor_send_status(uint32_t id, uint8_t *sseq, uint64_t off, int32_t skew,
                               uint16_t rx_miss, uint16_t gap, uint16_t sync_age_ms,
                               uint16_t capture_overflow, uint16_t event_drop,
                               uint8_t health_flags)
{
    status_pl_t s;
    s.seq = (*sseq)++;
    s.offset_tick = (int64_t)off;
    s.skew_ppm = (int16_t)(skew > 32767 ? 32767 : (skew < -32768 ? -32768 : skew));
    s.rx_miss = rx_miss;
    s.beacon_gap = (uint8_t)(gap > 255u ? 255u : gap);
    /* Cell estimate: VDDH (via SAADC VDDHDIV5) + the W5 diode drop. Sampled here,
     * right before TX, so VDDH reflects near-peak load. */
    s.batt_mv = (uint16_t)(meas_vddh_mv() + BATT_DIODE_DROP_MV);
    s.temp_c10 = meas_temp_c10();
    s.sync_age_ms = sync_age_ms;
    s.capture_overflow = capture_overflow;
    s.event_drop = event_drop;
    s.flags = health_flags;
    uint8_t tx[WIRE_STATUS];
    int wlen = sec_seal(tx, sizeof(tx), PKT_TYPE_STATUS, id, &s, sizeof(s));
    if (wlen < 0) { radio_start_rx(); return; } /* tx counter exhausted */
    /* LBT (KR920): transmit only on a clear channel. Busy → back off a short
     * id-derived jitter and let this cycle pass; STATUS is loss-tolerant and the
     * next cycle re-hashes to a fresh phase. */
    if (!radio_lbt_clear()) { board_delay_ms(3u + (uint32_t)(id & 7u)); radio_start_rx(); return; }
    radio_transmit(tx, wlen);
    radio_start_rx();
}

/* Cheap 32-bit mix for the STATUS phase: spreads (id, cycle) across the synced
 * cycle so sensors rarely overlap, and re-randomises every cycle so any overlap
 * is transient rather than a permanent pairing (DESIGN §2.8). */
static uint32_t hash32(uint32_t a, uint32_t b)
{
    uint32_t h = a * 2654435761u + b * 2246822519u;
    h ^= h >> 15; h *= 2246822519u; h ^= h >> 13;
    return h;
}

void run_sensor(int st)
{
    sensor_clock_t clock = {0};
    const sensor_anchor_t *anchor = &clock.anchor;
    const uint32_t my_id = node_sender_id(); /* our 32-bit on-air identity (chip id low word) */
    int timing_ready = 0;
    uint64_t timing_ready_tick = 0;
    sensor_queue_t queue = {0};
    uint32_t checkpoint_ms = board_millis() - STATUS_PERIOD_S * 1000u;

    uint8_t status_seq = 0;
    int sent_status = 0; /* already sent STATUS in the current beacon frame (reset on each beacon) */

    uint32_t last_blink = board_millis();
    uint8_t buf[WIRE_MAX];
    sec_replay_t from_master = {0}; /* replay window for the master's beacons/acks */

    if (st == 0) { radio_start_rx(); }

    for (;;) {
        usb_task();
        /* Serial provisioning works regardless of radio/role: plug the board in
         * and send `K <64-hex>` (also ?ID to identify it). */
        int uc;
        while ((uc = usb_read_byte()) >= 0) {
            switch (pu_feed(uc)) {
            case PU_CMD_SETKEY: provision_key(); break;
            case PU_CMD_ID: pu_emit_identity(node_devid_hi(), node_devid_lo()); pu_emit_ack("ID"); break;
            case PU_CMD_PING: pu_emit_ack("PING"); break;
            case PU_CMD_BAD: pu_emit_err("badcmd"); break;
            default: break;
            }
        }
#if defined(NODE_DEBUG)
        debug_id("sensor");
#endif
        if (st != 0) {
            uint32_t now = board_millis();
            if ((uint32_t)(now - last_blink) >= 1000u) { last_blink = now; board_led_toggle(); }
            continue;
        }
        capture_now64();

        sensor_anchor_t previous = *anchor;
        float rssi, snr;
        int n = radio_receive_q(buf, sizeof(buf), &rssi, &snr);
        if (n >= WIRE_BEACON && SEC_VT_TYPE(buf[0]) == PKT_TYPE_BEACON) {
            uint64_t l_rx = 0;
            capture_dio1_get(&l_rx);
            sec_meta_t m;
            beacon_pl_t b;
            if (sec_unseal(buf, n, &m, &b, sizeof(b)) == 0 &&
                m.node_id == NODE_MASTER &&
                sec_replay(&from_master, m.boot_id, m.ctr)) {
                board_led_toggle();
                if (sensor_clock_beacon(&clock, m.boot_id, &b, l_rx)) {
                    sensor_queue_reset(&queue);
                    timing_ready = 0;
                }
                sent_status = 0; /* new beacon frame — re-evaluate the STATUS slot */
            }
        }

        if (!board_hfclk_xtal()) {
            // A recovered oscillator needs fresh anchors; its old skew estimate
            // cannot certify captures spanning the clock-source transition.
            sensor_clock_lost(&clock);
            previous.have_off = previous.skew_valid = 0;
        }
        uint64_t health_tick = capture_now64();
        if (!timing_ready && sensor_health(anchor, health_tick) == HEALTH_EVENT_REQUIRED) {
            timing_ready = 1;
            timing_ready_tick = health_tick;
        }
        uint64_t first_tick, last_tick;
        uint32_t first_seq, last_seq;
        if (capture_sensor_loss(&first_tick, &last_tick, &first_seq, &last_seq) && timing_ready) {
            event_pl_t dropped = { .master_boot_id = clock.master_boot_id, .capture_seq = first_seq, .end_seq = last_seq,
                .ev_master_t = ev_to_master_t(anchor, first_tick),
                .end_tick = ev_to_master_t(anchor, last_tick),
                .flags = HEALTH_EVENT_REQUIRED };
            if (sensor_health(anchor, first_tick) != HEALTH_EVENT_REQUIRED)
                dropped.flags |= EVENT_TIME_UNKNOWN;
            sensor_note_loss(&queue, &dropped);
        }
        if (queue.loss_pending && queue.count < SENSOR_EVENT_QUEUE_LEN) {
            sensor_queue_push(&queue, &queue.loss);
            queue.loss_pending = 0;
        }
        uint64_t ev_tick;
        uint32_t capture_seq;
        int capture_xtal;
        while (capture_sensor_get(&ev_tick, &capture_seq, &capture_xtal)) {
            if (!timing_ready || ev_tick < timing_ready_tick) continue;
            const sensor_anchor_t *sample = ev_tick < anchor->ref_tick ? &previous : anchor;
            event_pl_t event = { .master_boot_id = clock.master_boot_id, .capture_seq = capture_seq, .end_seq = capture_seq,
                .sync_age_ms = sensor_sync_age_ms(sample, ev_tick),
                .flags = sensor_health(sample, ev_tick) };
            if (!capture_xtal) event.flags &= ~HEALTH_CLOCK_XTAL;
            event.ev_master_t = event.end_tick = ev_to_master_t(sample, ev_tick);
            if (event.flags != HEALTH_EVENT_REQUIRED || queue.loss_pending) {
                if (event.flags != HEALTH_EVENT_REQUIRED) event.flags |= EVENT_TIME_UNKNOWN;
                sensor_note_loss(&queue, &event);
                sat_inc_u16(&queue.drops);
                continue;
            }
            sensor_queue_push(&queue, &event);
        }
        if (!queue.count && !queue.loss_pending && timing_ready &&
            (uint32_t)(board_millis() - checkpoint_ms) >= STATUS_PERIOD_S * 1000u) {
            uint64_t at;
            uint32_t seq_at;
            if (capture_sensor_checkpoint(&at, &seq_at) &&
                sensor_health(anchor, at) == HEALTH_EVENT_REQUIRED) {
                uint64_t master_at = ev_to_master_t(anchor, at);
                event_pl_t event = { .master_boot_id = clock.master_boot_id,
                    .capture_seq = seq_at, .end_seq = seq_at, .ev_master_t = master_at, .end_tick = master_at,
                    .flags = HEALTH_EVENT_REQUIRED | EVENT_CHECKPOINT,
                    .sync_age_ms = sensor_sync_age_ms(anchor, at) };
                sensor_queue_push(&queue, &event);
                checkpoint_ms = board_millis();
            }
        }
        sensor_queue_poll(&queue, my_id, clock.master_boot_id, &from_master);

        /* STATUS: once per STATUS_PERIOD_S beacons, at a hash-chosen offset measured
         * FROM the beacon RxDone (clock.prev_l_rx) so the ~46 ms transmit sits in the
         * guarded middle of an inter-beacon gap and is never on air when a beacon
         * arrives — the radio can't receive while it transmits, so the previous
         * absolute-phase scheme made us deaf to the beacons it overlapped (DESIGN
         * §2.8). The (id, period) hash picks which beacon in the period carries our
         * STATUS and the offset within its gap, so sensors self-assign with no master
         * coordination and re-hash each period; the CAD in sensor_send_status defers a
         * rare sensor-vs-sensor overlap. */
        if (anchor->have_off && clock.have_prev && !sent_status &&
            (uint8_t)(clock.prev_seq % STATUS_PERIOD_S) == (uint8_t)(my_id % STATUS_PERIOD_S)) {
            /* Fixed beacon phase (my_id % STATUS_PERIOD_S) → STATUS lands on the same
             * 1-of-5 beacons every period, so the interval is a regular ~5 s (no jitter,
             * never drifts toward the STALE window) — like the old fixed slot, but self-
             * assigned from the chip id with no slot number. Only the in-gap offset is
             * re-hashed per period, so two sensors that share a phase still don't collide
             * permanently (self-healing); the CAD in sensor_send_status defers the rare
             * same-period overlap, and a lost STATUS is loss-tolerant. */
            uint32_t period = (uint32_t)(clock.prev_seq / STATUS_PERIOD_S);
            uint32_t within = STATUS_GAP_GUARD_MS + hash32(my_id, period) % STATUS_GAP_SPAN_MS;
            uint64_t status_tick = clock.prev_l_rx + (uint64_t)within * TICKS_PER_MS;
            if (capture_now64() >= status_tick) {
                uint64_t status_now = capture_now64();
                uint16_t overflow = capture_sensor_overflow();
                uint16_t age = sensor_sync_age_ms(anchor, status_now);
                uint8_t health = sensor_health(anchor, status_now);
                sensor_send_status(my_id, &status_seq, anchor->offset, anchor->skew, clock.rx_miss,
                                   clock.beacon_gap, age, overflow, queue.drops, health);
                sent_status = 1;
            }
        }
    }
}
