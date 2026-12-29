#include <stdint.h>
#include <stddef.h>

#include "board.h"
#include "radio.h"
#include "usb.h"
#include "capture.h"
#include "protocol.h"
#include "proto_usb.h"
#include "config.h"
#include "node_id.h"
#include "meas.h"
#include "secure.h"
#include "roles.h"
#include "master_clock.h"
#include "master_nodes.h"
#include "master_queue.h"

static master_queue_t queue;

/* Master-side AEAD verification failures (forgery / wrong key / corruption).
 * Unattributable (the node_id in a failed packet isn't authenticated), so it's a
 * single global counter, surfaced on the node-0 self-report D line. */
static uint32_t g_auth_drop;

static void master_emit_diag(const node_stat_t *s, int state, uint32_t now)
{
    const pu_diag_t diag = {
        .node_id = s->id, .state = state,
        .offset_tick = s->offset_tick, .skew_ppm = s->skew_ppm,
        .rx_miss = s->rx_miss, .beacon_gap = s->beacon_gap,
        .last_seen_ms = now - s->last_status_ms, .rssi = s->rssi, .snr = s->snr,
        .lat_ms = s->last_lat_ms, .temp_c10 = s->temp_c10, .batt_mv = s->batt_mv,
        .sec_drop = s->sec_drop, .provisioned = 1,
        .sync_valid = !!(s->health_flags & HEALTH_SYNC_VALID),
        .skew_valid = !!(s->health_flags & HEALTH_SKEW_VALID),
        .clock_xtal = !!(s->health_flags & HEALTH_CLOCK_XTAL),
        .sync_age_ms = s->sync_age_ms,
        .capture_overflow = s->capture_overflow, .event_drop = s->event_drop,
        .sensor_boot_id = s->rx.boot_id, .master_boot_id = sec_boot_id(),
    };
    pu_emit_diag(&diag);
}

static void master_self_report(int online, const usb_clock_t *clock)
{
    const pu_diag_t diag = {
        .is_master = 1, .state = online ? PU_STATE_OK : PU_STATE_LOST,
        .temp_c10 = meas_temp_c10(), .batt_mv = meas_vddh_mv(),
        .sec_drop = g_auth_drop, .provisioned = sec_provisioned(),
        .sync_valid = online, .skew_valid = online, .clock_xtal = board_hfclk_xtal(),
        .sync_age_ms = online ? 0 : UINT16_MAX,
        .queue_depth = (uint16_t)queue.count, .queue_overflow = queue.backpressure,
        .usb_ref_valid = clock ? clock->valid : 0, .usb_ref_ppm = clock ? clock->ppm : 0,
        .master_boot_id = sec_boot_id(),
    };
    pu_emit_diag(&diag);
}

void run_master(int st)
{
    static node_stat_t nodes[MAX_NODES];
    master_clock_t clock = {0};
    for (unsigned i = 0; i < MAX_NODES; i++) { nodes[i].last_state = -1; }
    uint8_t seq = 0;
    uint64_t m_tx_last = 0;
    uint32_t last = board_millis();
    uint8_t buf[WIRE_MAX];
    usb_clock_t usb_clock = {0};

    pu_emit_identity(node_devid_hi(), node_devid_lo());

    for (;;) {
        usb_task();

        int c;
        while ((c = usb_read_byte()) >= 0) {
            switch (pu_feed(c)) {
            case PU_CMD_ID:
                pu_emit_identity(node_devid_hi(), node_devid_lo());
                pu_emit_ack("ID");
                break;
            case PU_CMD_STATUS: {
                uint32_t now = board_millis();
                pu_emit_heartbeat((st == 0) ? capture_now64() : 0, now, seq, node_count_seen(nodes));
                for (unsigned i = 0; i < MAX_NODES; i++) {
                    if (nodes[i].used && nodes[i].seen) { master_emit_diag(&nodes[i], link_state_of(now, &nodes[i]), now); }
                }
                master_self_report(st == 0, &usb_clock);
                pu_emit_ack("STATUS");
                break;
            }
            case PU_CMD_PING:
                pu_emit_ack("PING");
                break;
            case PU_CMD_SETKEY:
                provision_key();
                break;
            case PU_CMD_EVENT_ACK:
                master_event_host_ack(&queue, pu_event_ack_node(), pu_event_ack_seq(),
                                      pu_event_ack_tick(), pu_event_ack_sensor_boot(), pu_event_ack_boot());
                break;
            case PU_CMD_CLOCK:
                if (st != 0) { pu_emit_err("clock"); break; }
                pu_emit_clock(pu_clock_token(), capture_now64(), sec_boot_id());
                break;
            case PU_CMD_BAD:
                pu_emit_err("badcmd");
                break;
            default:
                break;
            }
        }
        master_event_pump(&queue);
#if defined(NODE_DEBUG)
        debug_id("master");
#endif
        if (st != 0) {
            uint32_t now = board_millis();
            if ((uint32_t)(now - last) >= 1000u) {
                last = now;
                pu_emit_heartbeat(0, now, seq++, node_count_seen(nodes));
                if ((uint8_t)(seq % STATUS_PERIOD_S) == 0u) {
                    master_self_report(0, NULL);
                }
            }
            continue;
        }
        capture_now64();
        if (!master_clock_check(&clock, &queue)) { master_event_pump(&queue); continue; }
        usb_clock_poll(&usb_clock);

        uint32_t now = board_millis();
        if ((uint32_t)(now - last) >= 1000u) {
            last = now;
            /* No key yet → sec_seal refuses, so no beacon goes out; tell the PC. */
            if (!sec_provisioned() && (seq % 5u) == 0u) { pu_emit_err("noprov"); }
            beacon_pl_t b;
            b.seq = seq;
            b.m_tx_prev = m_tx_last;
            uint8_t tx[WIRE_BEACON];
            int wlen = sec_seal(tx, sizeof(tx), PKT_TYPE_BEACON, NODE_MASTER, &b, sizeof(b));
            /* Best-effort LBT before the beacon (KR920): sense the channel and, if
             * busy, re-sense up to BEACON_LBT_TRIES times spaced BEACON_LBT_GAP_MS
             * apart so an in-flight peer STATUS (~46 ms) finishes — then transmit
             * regardless. The beacon is the sync anchor with no retransmit, so it is
             * never dropped (a skip makes every sensor miss it). The wait does not
             * affect sync accuracy: sync rides the actual TxDone capture below, not
             * the nominal beacon instant. */
            if (wlen > 0) {
                for (unsigned i = 0; i < BEACON_LBT_TRIES && !radio_lbt_clear(); i++) {
                    board_delay_ms(BEACON_LBT_GAP_MS);
                }
                radio_transmit(tx, wlen);
                board_led_toggle(); /* heartbeat: blink on each beacon TX, mirroring the sensor's blink on beacon RX */
                uint64_t cap = 0;
                if (capture_dio1_get(&cap)) { m_tx_last = cap; }
            }
            radio_start_rx();

            pu_emit_heartbeat(capture_now64(), now, seq, node_count_seen(nodes));
            seq++;

            for (unsigned i = 0; i < MAX_NODES; i++) {
                if (!nodes[i].used || !nodes[i].seen) { continue; }
                int ls = link_state_of(now, &nodes[i]);
                if (ls != nodes[i].last_state) {
                    nodes[i].last_state = ls;
                    master_emit_diag(&nodes[i], ls, now);
                }
            }

            /* Master self-diag (node 0) every STATUS_PERIOD_S beacons: its own die
             * temp + charge-rail voltage. last_seen=0 (just measured); LoRa-only
             * fields are 0 since they don't apply to the master itself. The
             * sec_drop slot carries the global AEAD-failure count, and the
             * provisioned flag rides here so the server sees both. */
            if ((uint8_t)(seq % STATUS_PERIOD_S) == 0u) {
                master_self_report(1, &usb_clock);
            }
            continue;
        }

        float rssi = 0, snr = 0;
        int n = radio_receive_q(buf, sizeof(buf), &rssi, &snr);
        if (n <= 0) { continue; }
        uint8_t type = SEC_VT_TYPE(buf[0]);

        if (type == PKT_TYPE_EVENT && n >= WIRE_EVENT) {
            sec_meta_t m;
            event_pl_t e;
            if (sec_unseal(buf, n, &m, &e, sizeof(e)) != 0) { g_auth_drop++; continue; }
            /* Identify (auto-register) the sender by its id, then validate. */
            node_stat_t *ns = node_find_or_add(nodes, m.node_id);
            if (!ns) { continue; } /* registry full of live sensors */
            /* Session binding: the event must name THIS master's current boot_id.
             * An event captured under a previous master power-cycle names the old
             * session and is dropped — closing cross-reboot EVENT replay
             * (DESIGN §2.11). A sensor learns the current id from live beacons, so
             * after a master swap its events re-bind as soon as it re-syncs. */
            if (e.master_boot_id != sec_boot_id()) { ns->sec_drop++; continue; }
            /* Queue capacity is checked before advancing the replay window. If
             * the queue is full we deliberately withhold the radio ACK and let
             * a freshly sealed retry arrive after the host drains capacity. */
            if (!master_event_can_accept(&queue, m.node_id, &e, m.boot_id)) { continue; }
            if (!sec_replay(&ns->rx, m.boot_id, m.ctr)) { ns->sec_drop++; continue; }
            if (!(e.flags & (EVENT_LOSS | EVENT_CHECKPOINT)) &&
                ((e.flags & HEALTH_EVENT_REQUIRED) != HEALTH_EVENT_REQUIRED || e.sync_age_ms > SYNC_TTL_MS)) {
                ns->sec_drop++;
                continue;
            }
            /* Freshness backstop: reject a timestamp too far in the past (stale
             * replay) or implausibly in the future. Asymmetric — a real event is
             * at most a few ms ahead of master time (sync error). dt = now - ev. */
            uint64_t now_t = capture_now64();
            int64_t dt = (int64_t)now_t - (int64_t)e.ev_master_t;
            if (!(e.flags & (EVENT_LOSS | EVENT_CHECKPOINT)) &&
                (dt > (int64_t)EVENT_FRESH_MS * (int64_t)TICKS_PER_MS ||
                 dt < -((int64_t)EVENT_FUTURE_MS * (int64_t)TICKS_PER_MS))) {
                ns->sec_drop++; continue;
            }
            ns->seen = 1;
            ns->rssi = rssi;
            ns->snr = snr;
            ns->last_lat_ms = (uint32_t)((dt < 0 ? 0 : dt) / TICKS_PER_MS);
            /* The radio ACK is legal only after the event is resident in the
             * master's host-acknowledged queue. USB output is retried from that
             * queue until the server confirms the exact event key. */
            if (!master_event_enqueue(&queue, ns->id, &e, m.boot_id, rssi, snr)) { continue; }
            ack_pl_t a;
            a.node_id = m.node_id;
            a.ev_seq = e.ev_seq;
            a.sensor_boot_id = m.boot_id;
            a.ev_master_t = e.ev_master_t;
            uint8_t tx[WIRE_ACK];
            int wlen = sec_seal(tx, sizeof(tx), PKT_TYPE_ACK, NODE_MASTER, &a, sizeof(a));
            /* LBT before the ACK (KR920); if busy, skip — the sensor retransmits
             * and we re-ACK. */
            if (wlen > 0 && radio_lbt_clear()) { radio_transmit(tx, wlen); }
            radio_start_rx();
        } else if (type == PKT_TYPE_STATUS && n >= WIRE_STATUS) {
            sec_meta_t m;
            status_pl_t s;
            if (sec_unseal(buf, n, &m, &s, sizeof(s)) != 0) { g_auth_drop++; continue; }
            node_stat_t *ns = node_find_or_add(nodes, m.node_id);
            if (!ns) { continue; } /* registry full of live sensors */
            if (!sec_replay(&ns->rx, m.boot_id, m.ctr)) { ns->sec_drop++; continue; }
            node_apply_status(ns, &s, rssi, snr, board_millis());
            int ls = link_state_of(board_millis(), ns);
            ns->last_state = ls;
            master_emit_diag(ns, ls, board_millis());
        }
    }
}
