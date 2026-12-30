import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { effectScope, nextTick } from "vue";
import { scoreboardLiveAttempt } from "../../competition/modules/traffic/web/src/utils/scoreboard-live.js";

const traffic = new URL("../../competition/modules/traffic/", import.meta.url);
const stubs = {
  pinia: "export const defineStore = (id, setup) => setup;",
  "@shared/browser/useNotification.js": "export const useNotification = () => ({ notyf: { open() {}, error(message) { throw new Error(message); } } });",
};
const hooks = registerHooks({
  resolve(id, context, next) {
    if (Object.hasOwn(stubs, id)) return { url: "data:text/javascript," + encodeURIComponent(stubs[id]), shortCircuit: true };
    if (id.startsWith("@lib/")) return next(new URL(id.slice(1), traffic).href, context);
    if (id.startsWith("@shared/")) return next(new URL("../../" + id.slice(1), import.meta.url).href, context);
    if (id.startsWith(".") && !id.endsWith("js")) return next(id + ".js", context);
    return next(id, context);
  },
});
globalThis.localStorage = { getItem: () => null };
const { useWirelessStore } = await import("../../competition/modules/traffic/web/src/stores/wireless.js");
const { wirelessSessions, wirelessMapping, applyWirelessSession } = await import("../../competition/modules/traffic/web/src/composables/useSSE.js");
hooks.deregister();
delete globalThis.localStorage;

const run = { event_type: "가속", armed: true, run_id: "run", start_tick: "16000000", master_boot_id: 1,
  team: { num: 7 }, event_name: "Race", finished: false, updated_at: "2026-09-01T01:00:00.000Z" };

function mount(t, session, request) {
  t.mock.method(globalThis, "fetch", (url, options) => url.endsWith("/time")
    ? Response.json({ now: Date.now() })
    : request(url, options));
  wirelessSessions.value = { 가속: session };
  const scope = effectScope();
  t.after(() => scope.stop());
  return scope.run(() => useWirelessStore());
}

test("releasing control keeps a disarmed run that still accepts pre-fault evidence", async t => {
  const calls = [];
  const pending = { ...run, armed: false, verification: "invalid" };
  const store = mount(t, pending, (url, options) => {
    calls.push([options.method, decodeURIComponent(url.split("/wireless/")[1])]);
    return Response.json({});
  });
  await store.releaseLease("accel");
  assert.deepEqual(calls, [["DELETE", "lease/가속"]]);
  applyWirelessSession({ ...pending, finished: true });
  await store.releaseLease("accel");
  assert.deepEqual(calls.slice(1), [["POST", "select"], ["DELETE", "lease/가속"]]);
});

test("a delayed lease response cannot undo FINISH with the same session timestamp", async t => {
  const response = Promise.withResolvers();
  const store = mount(t, run, () => response.promise);
  const claim = store.claimLease("accel");
  const claimed = { ...run, controller: "operator#tab" };
  applyWirelessSession({ ...claimed, finished: true, result: 10025, saved_record_id: 15 });
  response.resolve(Response.json(claimed));
  await claim;
  const source = store.sourceFor("accel");
  assert.equal(source.isController, true);
  assert.equal(source.session.saved_record_id, 15);
  assert.equal(source.session.finished, true);
});

test("a fresh scoreboard recovers the actual start sensor time, not the green light", async t => {
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const store = mount(t, run, assert.fail);
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  wirelessMapping.value = [{ event_type: "가속", node_id: "A", role: "start" }];
  const timing = store.timing.accel;
  const live = () => scoreboardLiveAttempt({
    selectedFile: "FSK 2026 Race", year: 2026, session: wirelessSessions.value.가속, timing, records: [],
  });
  assert.equal(live(), null);
  const start_event = { id: 2, node_id: "A", master_tick: "48000000", master_boot_id: 1,
    server_time: "2026-09-01T01:00:02.000" };
  applyWirelessSession({ ...run, start_event });
  await nextTick();
  assert.equal(live()?.num, 7);
  assert.equal(timing.start.tick, 3000);
  assert.equal(timing.start.serverMs, Date.parse(start_event.server_time + "Z"));
  applyWirelessSession({ ...run, run_id: "new", start_tick: "64000000" });
  await nextTick();
  assert.equal(live(), null);
});
