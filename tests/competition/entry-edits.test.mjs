import { test } from "node:test";
import assert from "node:assert/strict";
import { effectScope, ref } from "vue";
import { editEntry } from "../../competition/modules/teams/web/src/entry-edit.js";
import { useYearScope } from "../../shared/browser/useYearScope.js";
import { categoryAppliesTo, categoryChanges } from "../../shared/common/inspection-category.js";

test("inline team edits carry only the stable ID and the changed column with its previous value", () => {
  const row = { id: 19, num: 7, univ: "University", team: "Team", type: "EV", vehicleTypeId: 32 };
  for (const [column, raw, key, before, value] of [
    ["num", "8", "number", 7, 8], ["univ", "Next", "university", "University", "Next"],
    ["team", "Next", "name", "Team", "Next"], ["type", "41", "vehicleTypeId", 32, 41],
    ["type", "", "vehicleTypeId", 32, null],
  ]) {
    assert.deepEqual(editEntry(row, column, raw), {
      id: 19, patch: { [key]: value, expected: { [key]: before } },
    });
  }
  assert.equal(editEntry(row, "type", "32"), null);
  assert.equal(editEntry(row, "num", "7"), null);
  assert.equal(editEntry(row, "num", ""), null);
  assert.equal(editEntry(row, "type", "EV"), null);
});

test("edited numbers reach server validation so the operator receives an error", () => {
  for (const raw of ["-1", "42.5"]) {
    assert.deepEqual(editEntry({ id: 19, num: 7 }, "num", raw), {
      id: 19, patch: { number: Number(raw), expected: { number: 7 } },
    });
  }
});

test("vehicle type previews show changes in both directions under name-based exclusions", () => {
  const categories = [
    { name: "전기", excluded_types: ["CV"] }, { name: "소음", excluded_types: ["EV"] },
    { name: "기타", excluded_types: ["EV", "CV"] }, { name: "공통", excluded_types: [] },
  ];
  assert.deepEqual(categoryChanges(categories, "EV", "CV"), { included: ["소음"], excluded: ["전기"] });
  assert.equal(categoryAppliesTo(categories[0], null), true);
  assert.equal(categoryAppliesTo(categories[0], "New"), true);
  assert.equal(categoryAppliesTo(structuredClone(categories[0]), "CV"), false);
});

test("file reads and request results are scoped to one visit to the selected year", async () => {
  const scope = effectScope();
  const year = ref(2026);
  const capture = scope.run(() => useYearScope(() => year.value));
  const file = capture();
  const data = Promise.withResolvers();
  const sent = [];
  const submit = data.promise.then(text => { if (file.current()) sent.push([file.year, text]); });
  year.value = 2027;
  year.value = 2026;
  data.resolve("teams");
  await submit;
  assert.deepEqual(sent, []);
  const next = capture();
  assert.equal(next.current(), true);
  scope.stop();
  assert.equal(next.current(), false);
});
