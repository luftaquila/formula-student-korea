#include "sensor_queue.h"
#include "board.h"
#include "node_id.h"
#include "roles.h"
#include "radio.h"

/* Perform one EVENT delivery attempt. The caller-owned pending queue preserves
 * the payload and schedules retries until ACK or bounded expiry. */
int sensor_try_send_event(const event_pl_t *e, uint32_t id,
                          uint32_t master_boot_id, sec_replay_t *from_master)
{
    if (!radio_lbt_clear()) { return 0; }
    uint8_t tx[WIRE_EVENT];
    int wlen = sec_seal(tx, sizeof(tx), PKT_TYPE_EVENT, id, e, sizeof(*e));
    if (wlen < 0) { return 0; }
    radio_transmit(tx, wlen);
    radio_start_rx();

    uint32_t t0 = board_millis();
    while ((uint32_t)(board_millis() - t0) < 120u) {
        uint8_t b[WIRE_MAX];
        int n = radio_receive(b, sizeof(b));
        if (n >= WIRE_ACK && SEC_VT_TYPE(b[0]) == PKT_TYPE_ACK) {
            sec_meta_t m;
            ack_pl_t a;
            if (sec_unseal(b, n, &m, &a, sizeof(a)) == 0 &&
                m.node_id == NODE_MASTER &&
                m.boot_id == master_boot_id &&
                a.node_id == id && a.ev_seq == e->ev_seq &&
                a.sensor_boot_id == sec_boot_id() &&
                a.ev_master_t == e->ev_master_t &&
                sec_replay(from_master, m.boot_id, m.ctr)) {
                return 1;
            }
        }
    }
    radio_start_rx();
    return 0;
}

/* Loss reports use the same bounded reliable queue as captures. Only the
 * unsent accumulator may change; a queued packet is immutable until its ACK. */
void sensor_note_loss(sensor_queue_t *queue, const event_pl_t *event)
{
    event_pl_t *loss = &queue->loss;
    if (!queue->loss_pending) { *loss = *event; queue->loss_pending = 1; }
    else {
        if ((int32_t)(event->capture_seq - loss->capture_seq) < 0) {
            loss->capture_seq = event->capture_seq; loss->ev_master_t = event->ev_master_t;
        }
        if ((int32_t)(event->end_seq - loss->end_seq) > 0) {
            loss->end_seq = event->end_seq; loss->end_tick = event->end_tick;
        }
    }
    loss->flags |= EVENT_LOSS | (event->flags & EVENT_TIME_UNKNOWN);
}

void sensor_queue_reset(sensor_queue_t *queue)
{
    /* Sequence and cumulative drop counters survive a new master session. */
    queue->head = queue->tail = queue->count = 0;
    queue->loss_pending = 0;
}

void sensor_queue_push(sensor_queue_t *queue, const event_pl_t *event)
{
    if (queue->count >= SENSOR_EVENT_QUEUE_LEN) {
        sensor_note_loss(queue, event);
        sat_inc_u16(&queue->drops);
        return;
    }
    sensor_pending_t *p = &queue->items[queue->head];
    p->event = *event;
    p->event.ev_seq = queue->sequence++;
    p->first_ms = p->retry_ms = board_millis();
    queue->head = (queue->head + 1u) % SENSOR_EVENT_QUEUE_LEN;
    queue->count++;
}

void sensor_queue_poll(sensor_queue_t *queue, uint32_t id, uint32_t master_boot_id, sec_replay_t *master)
{
    if (!queue->count) return;
    uint32_t now = board_millis();
    sensor_pending_t *p = &queue->items[queue->tail];
    if (!(p->event.flags & (EVENT_LOSS | EVENT_CHECKPOINT)) &&
        (uint32_t)(now - p->first_ms) >= SENSOR_EVENT_MAX_AGE_MS) {
        sensor_note_loss(queue, &p->event);
        sat_inc_u16(&queue->drops);
    } else {
        if ((int32_t)(now - p->retry_ms) < 0) return;
        if (!sensor_try_send_event(&p->event, id, master_boot_id, master)) {
            p->retry_ms = board_millis() + SENSOR_EVENT_RETRY_MS + ((p->event.ev_seq * 7u + id * 11u) & 31u);
            return;
        }
    }
    queue->tail = (queue->tail + 1u) % SENSOR_EVENT_QUEUE_LEN;
    queue->count--;
}
