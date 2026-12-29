#include "master_queue.h"
#include "board.h"
#include "proto_usb.h"
#include "roles.h"

static int event_key_eq(const master_event_t *q, uint32_t node_id, uint16_t ev_seq,
                        uint64_t ev_master_t, uint32_t sensor_boot_id, uint32_t master_boot_id)
{
    return q->event.master_boot_id == master_boot_id && q->sensor_boot_id == sensor_boot_id &&
           q->node_id == node_id && q->event.ev_seq == ev_seq && q->event.ev_master_t == ev_master_t;
}

static int master_event_queued(const master_queue_t *queue, uint32_t node_id,
                               const event_pl_t *event, uint32_t sensor_boot_id)
{
    unsigned at = queue->tail;
    for (unsigned i = 0; i < queue->count; i++) {
        if (event_key_eq(&queue->items[at], node_id, event->ev_seq, event->ev_master_t,
                         sensor_boot_id, event->master_boot_id)) { return 1; }
        at = (at + 1u) % MASTER_EVENT_QUEUE_LEN;
    }
    return 0;
}

int master_event_can_accept(master_queue_t *queue, uint32_t node_id, const event_pl_t *event,
                            uint32_t sensor_boot_id)
{
    if (queue->count < MASTER_EVENT_QUEUE_LEN ||
        master_event_queued(queue, node_id, event, sensor_boot_id)) { return 1; }
    sat_inc_u16(&queue->backpressure);
    return 0;
}

int master_event_enqueue(master_queue_t *queue, uint32_t node_id, const event_pl_t *event,
                         uint32_t sensor_boot_id, float rssi, float snr)
{
    if (!master_event_can_accept(queue, node_id, event, sensor_boot_id)) { return 0; }
    if (master_event_queued(queue, node_id, event, sensor_boot_id)) { return 1; }
    master_event_t *q = &queue->items[queue->head];
    q->node_id = node_id;
    q->sensor_boot_id = sensor_boot_id;
    q->event = *event;
    q->rssi = rssi;
    q->snr = snr;
    q->last_emit_ms = board_millis() - MASTER_USB_RETRY_MS;
    queue->head = (queue->head + 1u) % MASTER_EVENT_QUEUE_LEN;
    queue->count++;
    return 1;
}

void master_event_host_ack(master_queue_t *queue, uint32_t node_id, uint16_t ev_seq,
                           uint64_t ev_master_t, uint32_t sensor_boot_id, uint32_t master_boot_id)
{
    if (!queue->count) { return; }
    master_event_t *q = &queue->items[queue->tail];
    if (!event_key_eq(q, node_id, ev_seq, ev_master_t, sensor_boot_id, master_boot_id)) { return; }
    queue->tail = (queue->tail + 1u) % MASTER_EVENT_QUEUE_LEN;
    queue->count--;
}

void master_event_pump(master_queue_t *queue)
{
    if (!queue->count) { return; }
    master_event_t *q = &queue->items[queue->tail];
    uint32_t now = board_millis();
    if ((uint32_t)(now - q->last_emit_ms) < MASTER_USB_RETRY_MS) { return; }
    q->last_emit_ms = now;
    pu_emit_event(q->node_id, &q->event, q->sensor_boot_id, q->rssi, q->snr);
}
