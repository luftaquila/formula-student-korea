import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createRenderer, reactive, nextTick } from "vue";

const stubs = {
  "../stores/entry": "export const useEntryStore = () => ({ isLoaded: true, entries: [], getEntryByNum: num => ({ id: num, num }) });",
  "@shared/browser/useNotification.js": "export const useNotification = () => ({ notyf: { open() {} } });",
  "./useSSE": `import { ref } from "${import.meta.resolve("vue")}"; export const useSSE = () => ({ lastUpdate: ref(null) });`,
  "./useApi": "export const publishLiveAttempt = async () => {}; export const fetchRecord = async () => [];",
};
const hook = registerHooks({
  resolve(id, context, next) {
    if (Object.hasOwn(stubs, id)) return { url: "data:text/javascript," + encodeURIComponent(stubs[id]), shortCircuit: true };
    return next(id, context);
  },
});
const { useMeasurement } = await import("../../competition/modules/traffic/web/src/composables/useMeasurement.js");
hook.deregister();

function mount(t, wireless) {
  const calls = [];
  const serial = reactive({
    isController: !wireless, connected: true, green: { active: false }, mode: "endurance",
    setMode(mode) { calls.push(mode); },
    selectEvent(team) { calls.push(["select", team?.num]); },
    sendGreen(team) { calls.push(["start", team?.num]); },
    sendRed() { calls.push("stop"); return true; },
    reset() { calls.push("reset"); },
  });
  let control;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
  const app = renderer.createApp({
    setup() {
      control = useMeasurement({
        serial, wireless, mode: () => serial.mode, onSensor() {},
        clear() { calls.push("clear"); }, showSession() {},
      });
      return () => null;
    },
  });
  app.mount({});
  t.after(() => app.unmount());
  return { serial, calls, control };
}

for (const field of ["team", "name", "mode"]) {
  test("wired classification is detached from the last record on a change of " + field, async t => {
    const { control, serial } = mount(t, false);
    control.selectedTeam = 7;
    control.eventName = "Race/1";
    await control.handleGreen();
    const token = control.getRunToken();
    const key = control.measurementRunKey;
    const saved = { name: "Race.1", record: { recordId: 1, rowid: 1, num: 7, result: 10025 } };
    control.captureRecord(saved, token);
    await control.handleStop();
    control.eventName = " Race.1 ";
    await nextTick();
    assert.equal(control.recentRecord.recordId, 1);
    if (field === "team") control.selectedTeam = 8;
    if (field === "name") control.eventName = "Race 2";
    if (field === "mode") serial.mode = "accel";
    await nextTick();
    assert.equal(control.recentRecord, null);
    control.captureRecord(saved, token);
    control.handleStatusRecord(saved, key);
    control.handleStatusFinalize(true, null, key);
    assert.equal(control.recentRecord, null);
    assert.equal(control.attemptFinalized, false);
    control.handleStatusRecord({ name: control.eventName, record: { recordId: 2, status: "DNS" } }, control.measurementRunKey);
    assert.equal(control.recentRecord.recordId, 2);
  });
}

test("wired reset fences a late saved record, status and finalize response", async t => {
  const { control, calls } = mount(t, false);
  assert.equal(control.eventType, "내구");
  control.selectedTeam = 4;
  await control.handleGreen();
  const token = control.getRunToken();
  const key = control.measurementRunKey;
  await control.handleReset();
  const payload = { name: "file", record: { recordId: 1, rowid: 1 } };
  control.captureRecord(payload, token);
  control.handleStatusRecord(payload, key);
  control.handleStatusFinalize(true, null, key);
  assert.equal(control.recentRecord, null);
  assert.equal(control.attemptFinalized, false);
  assert.deepEqual(calls, ["endurance", "clear", "clear", ["start", 4], "clear", "reset"]);
});

test("START waits for the active SELECT and replaces the next team's queued SELECT", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { control, serial, calls } = mount(t, true);
  serial.isController = true;
  const first = Promise.withResolvers();
  serial.selectEvent = team => {
    calls.push(["select", team.num]);
    if (team.num === 1) return first.promise;
  };
  for (const num of [1, 2]) {
    control.selectedTeam = num;
    await nextTick();
    t.mock.timers.tick(400);
  }
  const start = control.handleGreen();
  await nextTick();
  assert.deepEqual(calls, [["select", 1]]);
  first.resolve();
  await start;
  assert.deepEqual(calls, [["select", 1], ["start", 2]]);
});

test("STOP cancels a pending start but clearing the previous run does not", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { control, serial, calls } = mount(t, true);
  serial.session = { event_name: "Race", team: { num: 1 }, run_id: null };
  await nextTick();
  serial.isController = true;
  for (const num of [2, 3]) {
    const selection = Promise.withResolvers();
    serial.selectEvent = () => selection.promise;
    control.selectedTeam = num;
    await nextTick();
    t.mock.timers.tick(400);
    const start = control.handleGreen();
    if (num === 2) await control.handleStop();
    serial.session = { event_name: "Race", team: { id: num, num }, run_id: null };
    await nextTick();
    selection.resolve();
    await start;
    if (num === 2) {
      assert.deepEqual(calls, ["clear", "stop"]);
      serial.session = { ...serial.session, run_id: "previous" };
      await nextTick();
    }
  }
  assert.deepEqual(calls.at(-1), ["start", 3]);
});

for (const interrupted of [false, true]) {
  test(`${interrupted ? "stopped" : "rejected"} START restores the pending selection before classification`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { control, serial, calls } = mount(t, true);
    serial.session = { event_name: "Race", team: { id: 1, num: 1 }, run_id: null };
    await nextTick();
    serial.isController = true;
    const clock = Promise.withResolvers();
    serial.sendGreen = () => clock.promise;
    control.selectedTeam = 2;
    control.eventName = "Race/2";
    await nextTick();
    const start = control.handleGreen();
    if (interrupted) await control.handleStop();
    clock.resolve(false);
    await start;
    t.mock.timers.tick(400);
    assert.deepEqual(calls.filter(Array.isArray), [["select", 2]]);
    assert.equal(control.selectionMatches, false);
    serial.session = { ...serial.session, team: { id: 2, num: 2 } };
    assert.equal(control.selectionMatches, false);
    serial.session.event_name = "Race.2";
    assert.equal(control.selectionMatches, true);
  });
}

test("wireless observers use server sessions without wired callbacks and pending selects cannot race START", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { control, serial, calls } = mount(t, true);
  serial.session = { event_name: "Course", team: { num: 1 }, run_id: null };
  await nextTick();
  assert.equal(control.selectedTeam, 1);
  await control.handleGreen();
  await control.handleReset();
  assert.deepEqual(calls, ["clear"]);
  serial.isController = true;
  control.selectedTeam = 2;
  await nextTick();
  await control.handleGreen();
  t.mock.timers.tick(500);
  assert.deepEqual(calls.at(-1), ["start", 2]);
  serial.session = { run_id: "second", saved_record_name: "file", finished: false };
  serial.green.active = true;
  await nextTick();
  assert.equal(control.isLocked, true);
  assert.equal(control.attemptFinalized, false);
  control.selectedTeam = 3;
  await nextTick();
  await control.handleGreen();
  t.mock.timers.tick(500);
  assert.deepEqual(calls, ["clear", ["start", 2], "clear"]);
});
