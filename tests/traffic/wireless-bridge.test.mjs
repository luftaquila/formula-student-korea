import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridgeBuffer, parseWirelessLine, ackLine } from "../../competition/modules/traffic/lib/wireless-lines.mjs";
import { createWirelessBridge } from "../../competition/modules/traffic/web/src/composables/wirelessBridge.js";
import { waitForCondition } from "../helpers/test-utils.mjs";

const line = "E AABB0001 65535 18446744073709551615 15 -60.00 9.00 4294967295 42 4294967295 4294967295 18446744073709551615 7000";
const diagnostic = "D AABB0001 OK -1600 10 0 0 2 -60.00 9.00 42 305 4111 0 1 1 1 XTAL 6999 1 2 3 4 1 -8 42 1";

test("framing rejects truncated USB rows and preserves 64-bit ticks", () => {
  const { event } = parseWirelessLine(line);
  assert.equal(ackLine(event), "C AABB0001 65535 18446744073709551615 4294967295 42");
  assert.equal(parseWirelessLine(diagnostic).telemetry.offset_us, -100);
  assert.equal(parseWirelessLine(diagnostic).telemetry.usb_ref_ppm, -8);
  for (const bad of ["E", "D 1 OK", line.replace("65535", "65536"), "T short 7 1", "X bad"]) {
    assert.equal(parseWirelessLine(bad), null);
  }
});

test("the buffer retains rejected, unconfirmed and unwritten evidence, in batches of at most 200", async () => {
  const writes = [], sizes = [];
  const buffer = createBridgeBuffer({
    ingest: async ({ events }) => {
      sizes.push(events.length);
      if (sizes.length === 1) throw new Error("offline");
      if (sizes.length === 2) return { acknowledged: [{ ...events[0], sensor_boot_id: 1 }] };
      return { acknowledged: events };
    },
    write: async value => { writes.push(value); return writes.length > 1; },
  });
  for (let i = 0; i < 201; i++) buffer.enqueue({ event: { ...parseWirelessLine(line).event, ev_seq: i } });
  await assert.rejects(buffer.flush(), /offline/);
  await buffer.flush();
  assert.equal(writes.length, 0);
  await buffer.flush();
  await buffer.flush();
  await buffer.flush();
  assert.deepEqual(sizes, [200, 200, 200, 2]);
  assert.equal(writes.length, 202);
  assert.equal(writes[0], writes[200]);
});

function setup(t, { opening, ingest, wakeLock } = {}) {
  const writes = [], connected = [], ports = [], errors = [];
  const serial = new EventTarget();
  const page = new EventTarget();
  page.visibilityState = "visible";
  serial.requestPort = async () => {
    const port = {
      readable: new ReadableStream({ start(controller) { ports.push({ push: v => controller.enqueue(new TextEncoder().encode(v)) }); } }),
      writable: new WritableStream({ write(bytes) { writes.push(new TextDecoder().decode(bytes)); } }),
      async open() { await opening; },
      async close() {
        assert.equal(port.readable.locked, false);
        assert.equal(port.writable.locked, false);
        port.closed = true;
      },
    };
    ports.at(-1).port = port;
    return port;
  };
  const bridge = createWirelessBridge({
    navigator: { serial, wakeLock }, document: page, ingest,
    offline: async () => connected.push("offline"),
    setConnected: value => connected.push(value),
    error: message => errors.push(message), occupied: () => false,
  });
  t.after(bridge.close);
  return { page, bridge, writes, connected, ports, errors };
}

test("close during port.open invalidates the pending connection and releases the port", async t => {
  const gate = Promise.withResolvers();
  const { bridge, ports, connected, writes } = setup(t, { opening: gate.promise });
  const opening = bridge.open();
  await Promise.resolve();
  const closing = bridge.close();
  gate.resolve();
  await closing;
  assert.equal(await opening, false);
  assert.equal(ports[0].port.closed, true);
  assert.deepEqual(connected, [false]);
  assert.deepEqual(writes, []);
});

test("an old commit or wake lock arriving after close cannot affect the new connection", async t => {
  const saved = Promise.withResolvers();
  const started = Promise.withResolvers();
  const lock = Promise.withResolvers();
  let releases = 0;
  const { bridge, ports, connected, writes, page } = setup(t, {
    ingest: async body => { started.resolve(body); return saved.promise; },
    wakeLock: { request: () => lock.promise },
  });
  assert.equal(await bridge.open(), true);
  ports[0].push(line.slice(0, 9));
  ports[0].push(line.slice(9) + "\n");
  const batch = await started.promise;
  await bridge.close();
  lock.resolve({ release() { releases++; } });
  await Promise.resolve();
  assert.equal(releases, 1);
  assert.equal(await bridge.open(), true);
  saved.resolve({ acknowledged: batch.events });
  page.dispatchEvent(new Event("visibilitychange"));
  await waitForCondition(() => writes.length >= 2);
  await bridge.close();
  assert.deepEqual(connected, [true, false, "offline", true, false, "offline"]);
  assert.deepEqual(writes, ["?STATUS\n", "?STATUS\n"]);
  assert.ok(ports.every(item => item.port.closed));
});
