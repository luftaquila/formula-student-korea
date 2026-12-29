#include <stdio.h>
#include "../../../competition/modules/traffic/device/wireless/firmware/src/proto_usb.c"

int usb_write(const char *s) { return fputs(s, stdout) >= 0; }

int main(void)
{
    pu_emit_diag(&(pu_diag_t){
        .node_id = 0xAABB0001, .is_master = 0, .state = PU_STATE_STALE,
        .offset_tick = -1600, .skew_ppm = 17, .rx_miss = 3,
        .beacon_gap = 4, .last_seen_ms = 5, .rssi = -70.5f,
        .snr = 8.25f, .lat_ms = 9, .temp_c10 = 215,
        .batt_mv = 3800, .sec_drop = 12, .provisioned = 1,
        .sync_valid = 1, .skew_valid = 0, .clock_xtal = 1,
        .sync_age_ms = 65535, .capture_overflow = 13, .event_drop = 14,
        .queue_depth = 0, .queue_overflow = 0, .usb_ref_valid = 0,
        .usb_ref_ppm = 0, .sensor_boot_id = 4294967295u, .master_boot_id = 42,
    });
    pu_emit_diag(&(pu_diag_t){
        .node_id = 0, .is_master = 1, .state = PU_STATE_OK,
        .offset_tick = 0, .skew_ppm = 0, .rx_miss = 0,
        .beacon_gap = 0, .last_seen_ms = 0, .rssi = 0,
        .snr = 0, .lat_ms = 0, .temp_c10 = 233,
        .batt_mv = 5111, .sec_drop = 31, .provisioned = 1,
        .sync_valid = 1, .skew_valid = 1, .clock_xtal = 1,
        .sync_age_ms = 0, .capture_overflow = 0, .event_drop = 0,
        .queue_depth = 77, .queue_overflow = 88, .usb_ref_valid = 1,
        .usb_ref_ppm = -19, .sensor_boot_id = 0, .master_boot_id = 42,
    });
    pu_emit_diag(&(pu_diag_t){
        .node_id = 0, .is_master = 1, .state = PU_STATE_LOST,
        .offset_tick = 0, .skew_ppm = 0, .rx_miss = 0,
        .beacon_gap = 0, .last_seen_ms = 0, .rssi = 0,
        .snr = 0, .lat_ms = 0, .temp_c10 = 233,
        .batt_mv = 5111, .sec_drop = 31, .provisioned = 0,
        .sync_valid = 0, .skew_valid = 0, .clock_xtal = 0,
        .sync_age_ms = 65535, .capture_overflow = 0, .event_drop = 0,
        .queue_depth = 77, .queue_overflow = 88, .usb_ref_valid = 0,
        .usb_ref_ppm = 0, .sensor_boot_id = 0, .master_boot_id = 42,
    });
    return 0;
}
