#include "master_clock.h"
#include "board.h"
#include "secure.h"
#include "capture.h"
#include "node_id.h"

void usb_clock_poll(usb_clock_t *clock)
{
    uint64_t tick;
    uint16_t frame;
    uint32_t now = board_millis();
    if (!capture_usb_sof_sample(&tick, &frame)) {
        if ((uint32_t)(now - clock->last_sof_ms) > 100u) {
            clock->started = 0;
            clock->valid = 0;
        }
        return;
    }
    frame &= 0x07ffu;
    if (!clock->started) {
        clock->started = 1;
        clock->last_frame = frame;
        clock->frames = 0;
        clock->start_tick = tick;
        clock->last_sof_ms = now;
        return;
    }
    uint16_t delta = (uint16_t)((frame - clock->last_frame) & 0x07ffu);
    if (delta == 0u) {
        if ((uint32_t)(now - clock->last_sof_ms) > 100u) {
            clock->started = 0;
            clock->valid = 0;
        }
        return;
    }
    if (delta > USB_CLOCK_MAX_GAP_FRAMES) {
        clock->started = 0;
        clock->valid = 0;
        return;
    }
    clock->last_frame = frame;
    clock->last_sof_ms = now;
    clock->frames += delta;
    if (clock->frames >= USB_CLOCK_WINDOW_FRAMES) {
        uint64_t expected = (uint64_t)clock->frames * TICKS_PER_MS;
        int64_t error = (int64_t)(tick - clock->start_tick) - (int64_t)expected;
        int64_t expected_i = (int64_t)expected;
        int64_t ppm = (error / expected_i) * 1000000 +
                      (error % expected_i) * 1000000 / expected_i;
        clock->ppm = (int32_t)(ppm > INT32_MAX ? INT32_MAX :
                               (ppm < INT32_MIN ? INT32_MIN : ppm));
        clock->valid = 1;
        clock->frames = 0;
        clock->start_tick = tick;
    }
}

// A clock-source fault ends the timebase session. Its reliable marker precedes
// new-session data; sensors must acquire fresh offset/skew after recovery.
int master_clock_check(master_clock_t *clock, master_queue_t *queue)
{
    if (!board_hfclk_xtal() && !clock->faulted) {
        uint64_t at = capture_now64();
        clock->fault = (event_pl_t){ .ev_seq = clock->fault_seq++, .master_boot_id = sec_boot_id(),
            .ev_master_t = at, .end_tick = at, .flags = EVENT_LOSS };
        clock->faulted = 1; clock->reported = 0;
    }
    if (!clock->faulted) return 1;
    if (!clock->reported) clock->reported = master_event_enqueue(queue, NODE_MASTER, &clock->fault, clock->fault.master_boot_id, 0, 0);
    if (clock->reported && board_hfclk_xtal()) {
        sec_init();
        clock->faulted = 0;
        return 1;
    }
    return 0;
}
