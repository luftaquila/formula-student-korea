/* Boot once into the role selected by USB enumeration. */
#include "board.h"
#include "radio.h"
#include "usb.h"
#include "capture.h"
#include "config.h"
#include "node_id.h"
#include "secure.h"
#include "roles.h"

/* ===== role by USB ====================================================== */

/* Pump the USB stack up to ROLE_SETTLE_MS for a PC to enumerate us. Returns 1
 * (master) as soon as a host is present, else 0 (sensor) when the window closes.
 * Role is decided ONCE here at boot. There is deliberately no live re-check /
 * auto-reset: USB host presence (tud_mounted) can drop when the host isn't
 * actively holding the CDC port (e.g. USB autosuspend), and an auto-reset on that
 * rebooted the master — resetting the beacon sequence and wrecking sensor sync.
 * To change a board's role, reset/power-cycle it (you reboot it on reconnect
 * anyway). */
static int role_decide_master(void)
{
    uint32_t t0 = board_millis();
    for (;;) {
        usb_task();
        if (usb_host_present()) { return 1; }
        if ((uint32_t)(board_millis() - t0) >= ROLE_SETTLE_MS) { return 0; }
    }
}

int main(void)
{
    board_init();
    node_init();
    sec_init(); /* seed boot_id (RNG) + reset tx counter before any sealed TX */
    usb_init();

    /* Role by USB (DESIGN §8): master if a PC host enumerates us within the
     * settle window, else sensor. Decide once; a role change requires reboot. */
    int master = role_decide_master();

    /* USB may have started HFXO while the role was being resolved. Inspect the
     * actual source only after that window, then fail closed: TIMER1/radio work
     * is never started on HFINT. Provisioning and RC diagnostics remain usable. */
    int st = -1;
    if (board_hfclk_xtal()) {
        st = radio_begin(node_freq_mhz());
        if (st == 0) {
            capture_init();
            if (master) { capture_usb_sof_enable(); }
        }
    }

    if (master) {
        run_master(st);
    } else {
        run_sensor(st);
    }
}
