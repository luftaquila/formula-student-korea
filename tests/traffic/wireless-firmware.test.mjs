import test from 'node:test';
import assert from 'node:assert/strict';
import * as protocol from '../../competition/modules/traffic/lib/wireless-protocol.mjs';
import { parseWirelessLine } from '../../competition/modules/traffic/lib/wireless-lines.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = fileURLToPath(new URL('./firmware/', import.meta.url));
function runFirmware(t, source, args = []) {
  const build = mkdtempSync(join(tmpdir(), 'fsk-firmware-test-'));
  t.after(() => rmSync(build, { recursive: true, force: true }));
  const binary = join(build, 'test');
  const wired = join(fixtures, "../../../competition/modules/traffic/device/wired/firmware/controller");
  const extra = source === "wired.c" ? ["-I" + wired, join(wired, "controller_io.c")] : [];
  const wireless = join(fixtures, "../../../competition/modules/traffic/device/wireless/firmware/src");
  const modules = {
    "clock.c": ["sensor_clock", "master_nodes"],
    "rollover.c": ["master_nodes"],
    "master-queue.c": ["master_clock", "master_queue"],
    "ack.c": ["sensor_queue"],
    "firmware.c": ["sensor_role", "sensor_queue", "sensor_clock", "role_usb"],
  }[source] ?? [];
  extra.push("-I" + wireless, ...modules.map(name => join(wireless, name + ".c")));
  execFileSync('cc', ['-std=c11', '-O0', `-I${join(fixtures, 'stubs')}`,
    '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections',
    ...extra, join(fixtures, source), '-o', binary], { timeout: 30000 });
  return execFileSync(binary, args, { timeout: 3000, stdio: 'pipe', encoding: 'utf8' }).trim();
}

test('wired CDC preserves commands, simultaneous captures and in-flight USB buffers through rollover, backpressure and disconnect', t => runFirmware(t, 'wired.c'));

test('beacon gaps, clock renewal and sensor replacement preserve only valid state', t => runFirmware(t, 'clock.c'));
test('timer rollover preserves elapsed time, link health, and pending events', t => runFirmware(t, 'rollover.c'));
test('an edge during initial skew acquisition does not poison later synchronized events', t => runFirmware(t, 'firmware.c'));
test('authenticated ACK from an old master session cannot evict the pending event', t => runFirmware(t, 'ack.c'));
test('USB capture boundaries and event acknowledgements preserve full tick and boot identity', t => runFirmware(t, 'usb-protocol.c'));

test("a capture clock fault is reliably reported and does not block later healthy captures", t => runFirmware(t, "firmware.c", ["fault"]));
test('master backpressure preserves events and clock renewal preserves old-session acknowledgements', t => runFirmware(t, 'master-queue.c'));
test('ISR overflow retains the lost capture range and the next edge recovers without reboot', t => runFirmware(t, 'capture-queue.c'));

test("wireless radio constants and sync expiry agree with the actual sensor code", t => {
  const [constants, ...health] = runFirmware(t, "firmware.c", ["contract"]).split("\n");
  assert.equal(constants, "9 16000 7000 100 15 16 32 64");
  assert.equal(constants, [
    protocol.WIRELESS_PROTOCOL_VERSION, protocol.MASTER_TICKS_PER_MS, protocol.WIRELESS_SYNC_MAX_AGE_MS,
    protocol.WIRELESS_MAX_SKEW_PPM, protocol.CAPTURE_HEALTH, protocol.CAPTURE_LOSS,
    protocol.CAPTURE_CHECKPOINT, protocol.CAPTURE_TIME_UNKNOWN,
  ].join(" "));
  assert.deepEqual(health, ["15", "15", "14"]);
  for (const [i, flags] of health.entries()) {
    const sync_age_ms = 6999 + i;
    assert.equal(protocol.healthyCapture({ flags: 15, sync_age_ms }), flags === "15");
    assert.equal(protocol.healthyCheckpoint({ flags: 47, sync_age_ms }), flags === "15");
    assert.equal(protocol.healthyCapture({ flags: 31, sync_age_ms }), false);
  }
});

test("C emitted capture, loss range and checkpoint round-trip through the browser and server codec", t => {
  const rows = runFirmware(t, "usb-protocol.c").split("\n");
  const values = rows.map(line => parseWirelessLine(line).event);
  assert.deepEqual(values.map(e => [e.flags, e.ev_seq, e.capture_seq, e.end_seq]), [
    [15, 65535, 4294967295, 4294967295], [31, 0, 4294967295, 0], [47, 0, 0, 0],
  ]);
  for (const row of values) {
    assert.equal(row.master_tick, "18446744073709551615");
    assert.equal(row.sensor_boot_id, 42);
    assert.equal(row.sync_age_ms, 7000);
    assert.deepEqual(protocol.parseEvidence(row).event, row);
  }
});

test("sensor, online master and offline master diagnostics preserve every USB field", t => {
  const lines = runFirmware(t, "diagnostics.c").split("\n");
  assert.deepEqual(lines, [
    "D AABB0001 STALE -1600 17 3 4 5 -70.50 8.25 9 215 3800 12 1 1 0 XTAL 65535 13 14 0 0 0 0 4294967295 42",
    "D 0 OK 0 0 0 0 0 0.00 0.00 0 233 5111 31 1 1 1 XTAL 0 0 0 77 88 1 -19 0 42",
    "D 0 LOST 0 0 0 0 0 0.00 0.00 0 233 5111 31 0 0 0 RC 65535 0 0 77 88 0 0 0 42",
  ]);
  const [sensor, master, offline] = lines.map(line => parseWirelessLine(line).telemetry);
  assert.deepEqual(sensor, {
    node_id: "AABB0001", link_state: "degraded", offset_us: -100, skew_ppm: 17,
    rx_miss: 3, beacon_gap: 4, last_seen_ms: 5, rssi: -70.5, snr: 8.25, latency_ms: 9,
    temp_c10: 215, batt_mv: 3800, sec_drop: 12, provisioned: 1, sync_valid: 1, skew_valid: 0,
    clock_source: "xtal", sync_age_ms: 65535, capture_overflow: 13, event_drop: 14,
    queue_depth: 0, queue_overflow: 0, usb_ref_valid: 0, usb_ref_ppm: 0, sensor_boot_id: 4294967295, master_boot_id: 42,
  });
  assert.deepEqual([master.queue_depth, master.queue_overflow, master.usb_ref_ppm], [77, 88, -19]);
  assert.deepEqual([offline.link_state, offline.sync_age_ms, offline.master_boot_id], ["lost", 65535, 42]);
});
