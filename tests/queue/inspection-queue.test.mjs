import test from "node:test";
import assert from "node:assert/strict";
import { ref, effectScope } from "vue";
import {
  useInspectionQueue, validQueueSnapshot,
} from "../../competition/modules/queue/web/src/composables/useInspectionQueue.js";

test("an empty queue snapshot is distinct from a missing or malformed snapshot", () => {
  assert.equal(validQueueSnapshot({ activeInspections: [], allBooths: {} }), true);
  for (const data of [null, {}, { activeInspections: [] }, { activeInspections: [null], allBooths: {} },
    { activeInspections: [], allBooths: { report: null } }]) assert.equal(validQueueSnapshot(data), false);
});

test("a tab owns its requests and booth selection, including A/B/A and a reconnect", async (t) => {
  const online = ref(true);
  const pending = [];
  const scope = effectScope();
  const view = scope.run(() => useInspectionQueue(online, () => {
    const query = Promise.withResolvers();
    pending.push(query);
    return query.promise;
  }, assert.fail));
  t.after(() => scope.stop());
  const answer = async (i, num) => {
    pending[i].resolve([{ num }]);
    await pending[i].promise;
  };
  view.currentTab.value = "chassis";
  view.currentTab.value = "rain";
  await answer(1, 12);
  assert.equal(view.currentQueue.value[0].num, 12);
  view.boothSelectedTeam.value[1] = 12;
  view.currentTab.value = "chassis";
  assert.deepEqual(view.boothSelectedTeam.value, {});
  assert.ok(!view.queueReady.value && !view.currentQueue.value.length);
  await answer(2, 10);
  await answer(0, 11);
  assert.equal(view.currentQueue.value[0].num, 10);
  online.value = false;
  assert.equal(view.queueReady.value, false);
  online.value = true;
  await answer(3, 15);
  assert.equal(view.currentQueue.value[0].num, 15);
  assert.equal(view.queueReady.value, true);
});
