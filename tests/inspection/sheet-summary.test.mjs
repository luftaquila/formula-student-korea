import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { useSheetSummary } from "../../competition/modules/inspection/web/src/composables/useSheetSummary.js";

test("reconnecting restores missed inspections and retains newer events during the read", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const year = ref(2026);
  const events = { lastUpdate: ref(null), lastInspectorUpdate: ref(null), reconnected: ref(null) };
  const reads = [];
  const errors = [];
  const { summary, reload } = scope.run(() => useSheetSummary(year, events, selected => {
    const read = Promise.withResolvers();
    reads.push({ ...read, selected });
    return read.promise;
  }, message => errors.push(message)));
  const snapshot = result => ({ categories: [{ id: 1 }], teams: { 7: { results: { 1: result }, inspectors: {} } } });
  const initial = reload();
  reads[0].resolve(snapshot("PASS"));
  await initial;
  events.reconnected.value = 1;
  await nextTick();
  assert.equal(reads.length, 2);
  const cell = { year: 2026, team_num: 7, category_id: 2 };
  events.lastUpdate.value = { ...cell, result: "PASS" };
  events.lastInspectorUpdate.value = { ...cell, inspectors: ["A"] };
  events.lastUpdate.value = { ...cell, year: 2025, result: "FAIL" };
  reads[1].resolve(snapshot("FAIL"));
  await nextTick();
  assert.deepEqual(summary.value.teams[7], { results: { 1: "FAIL", 2: "PASS" }, inspectors: { 2: ["A"] } });

  events.reconnected.value = 2;
  await nextTick();
  year.value = 2027;
  const next = reload();
  assert.equal(reads[3].selected, 2027);
  reads[3].resolve(snapshot("PASS"));
  await next;
  reads[2].resolve(snapshot("FAIL"));
  await nextTick();
  assert.equal(summary.value.teams[7].results[1], "PASS");
  assert.deepEqual(errors, []);

  // An unavailable snapshot must not leave an unverified PASS on display.
  events.reconnected.value = 3;
  await nextTick();
  reads[4].reject(new Error("offline"));
  await nextTick();
  assert.equal(errors.length, 1);
  assert.deepEqual(summary.value.teams, {});
});
