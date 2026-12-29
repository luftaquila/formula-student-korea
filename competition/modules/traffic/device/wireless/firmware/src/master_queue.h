#pragma once
#include "config.h"
#include "protocol.h"

typedef struct {
    uint32_t node_id;
    uint32_t sensor_boot_id;
    event_pl_t event;
    float rssi, snr;
    uint32_t last_emit_ms;
} master_event_t;

typedef struct {
    master_event_t items[MASTER_EVENT_QUEUE_LEN];
    unsigned head, tail, count;
    uint16_t backpressure;
} master_queue_t;

int master_event_can_accept(master_queue_t *queue, uint32_t node_id, const event_pl_t *event,
                            uint32_t sensor_boot_id);
int master_event_enqueue(master_queue_t *queue, uint32_t node_id, const event_pl_t *event,
                         uint32_t sensor_boot_id, float rssi, float snr);
void master_event_host_ack(master_queue_t *queue, uint32_t node_id, uint16_t ev_seq,
                           uint64_t ev_master_t, uint32_t sensor_boot_id, uint32_t master_boot_id);
void master_event_pump(master_queue_t *queue);
