#pragma once
#include "config.h"
#include "protocol.h"
#include "secure.h"

typedef struct {
    event_pl_t event;
    uint32_t first_ms;
    uint32_t retry_ms;
} sensor_pending_t;

typedef struct {
    sensor_pending_t items[SENSOR_EVENT_QUEUE_LEN];
    unsigned head, tail, count;
    uint16_t sequence, drops;
    event_pl_t loss;
    int loss_pending;
} sensor_queue_t;

void sensor_queue_reset(sensor_queue_t *queue);
void sensor_note_loss(sensor_queue_t *queue, const event_pl_t *event);
void sensor_queue_push(sensor_queue_t *queue, const event_pl_t *event);
void sensor_queue_poll(sensor_queue_t *queue, uint32_t id, uint32_t master_boot_id, sec_replay_t *master);
int sensor_try_send_event(const event_pl_t *e, uint32_t id, uint32_t master_boot_id, sec_replay_t *from_master);
