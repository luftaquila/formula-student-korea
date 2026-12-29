import { ref } from "vue";
import { test } from "node:test";
import assert from "node:assert/strict";
import { editableFileName, useRecordFile } from "../../competition/modules/traffic/web/src/composables/useRecordFile.js";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";

const a = "FSK " + currentCompetitionYear() + " A";
const b = "FSK " + currentCompetitionYear() + " B";
const row = id => ({ rowid: 1, recordId: id, result: null, status: "DNS", oc: 0 });
const deferred = () => Promise.withResolvers();

test("manual add requires an exact current KST year and a non-empty name", () => {
  const last = new Date("2025-12-31T14:59:59Z");
  assert.equal(editableFileName("FSK 2025 A", last), "A");
  for (const name of ["FSK 2025 A", "FSK2026 A", "FSK 2026 ", "2026 A", null]) {
    assert.equal(editableFileName(name, new Date(+last + 1000)), null);
  }
});

test("the latest read always settles loading, even if a silent refresh supersedes a foreground read", async () => {
  const selected = ref(a);
  const jobs = [];
  const errors = [];
  const state = useRecordFile(selected, () => {
    const job = deferred();
    jobs.push(job);
    return job.promise;
  }, error => errors.push(error));
  const first = state.read();
  const refresh = state.read({ background: true });
  jobs[1].resolve([row(2)]);
  await refresh;
  assert.equal(state.loading.value, false);
  jobs[0].reject(new Error("obsolete"));
  await first;
  assert.equal(errors.length, 0);
  const third = state.read({ background: true });
  jobs[2].reject(new Error("offline"));
  await third;
  assert.equal(state.records.value[0].recordId, 2);
  assert.equal(errors.length, 1);
  const deleted = state.read({ background: true });
  jobs[3].reject(Object.assign(new Error("deleted"), { status: 404 }));
  await deleted;
  assert.deepEqual(state.records.value, []);
  const final = state.read();
  selected.value = null;
  assert.equal(state.loading.value, false);
  jobs[4].resolve([row(3)]);
  await final;
  assert.deepEqual(state.records.value, []);
});

for (const field of ["status", "remove", "scoreboard", "cones", "oc", "detail"]) {
  test("stale " + field + " responses cannot change another file, a new selection or a recycled row", async () => {
    const selected = ref(a);
    const state = useRecordFile(selected);
    for (const next of [b, a, "same"]) {
      selected.value = a;
      const job = deferred();
      state.records.value = [row(1)];
      const pending = state.change(row(1), field, target => {
        assert.equal(target.name, a);
        assert.equal(target.recordId, 1);
        return job.promise;
      });
      if (next !== "same") {
        selected.value = b;
        selected.value = next;
      }
      const replacement = row(next === "same" ? 2 : 1);
      state.records.value = [{ ...replacement }];
      job.resolve({ [field]: 4 });
      await pending;
      assert.deepEqual(state.records.value, [replacement]);
    }
  });
}

test("last edit to a field wins without overwriting another field", async () => {
  const state = useRecordFile(ref(a));
  state.records.value = [row(1)];
  const first = deferred();
  const write = state.change(row(1), "oc", () => first.promise);
  await state.change(row(1), "oc", async () => ({ oc: 3, status: "DSQ" }));
  first.resolve({ oc: 2 });
  await write;
  assert.deepEqual(state.records.value, [{ ...row(1), oc: 3 }]);
});
