import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calculateAdjustedResult } from "../../competition/modules/score/lib/adjusted-result.mjs";
import { resolveCornerWeight } from "../../competition/modules/score/lib/corner-weight.mjs";
import { calculateEnduranceTimes, enduranceResults } from "../../competition/modules/score/lib/endurance-time.mjs";
import { eventResults, selectEventResult } from "../../competition/modules/score/lib/event-results.mjs";
import { scoreTotals, eventPoints } from "../../competition/modules/score/lib/score-totals.mjs";
import { buildOfficialScoreWorkbookModel } from "../../competition/modules/score/web/src/lib/officialScoreWorkbook.js";

test("the reviewed field roles refer to the loaded year's IDs and never fall back on a partial key match", () => {
  const tree = JSON.parse(readFileSync(new URL("../../.github/inspection-template-2026.json", import.meta.url)));
  const cat = tree.find(c => c.name === "코너웨이트");
  const fields = cat.subcategories.flatMap(s => s.groups.flatMap(g => g.items));
  for (const id of [10, 1000]) {
    cat.id = id;
    fields.forEach((f, i) => { f.id = id + 1 + i; });
    const { items, categoryId } = resolveCornerWeight(tree);
    assert.equal(categoryId, id);
    assert.deepEqual(Object.values(items).map(key => fields.find(f => f.id === key).name),
      ["공차중량", "FL", "FR", "RL", "RR"]);
  }
  fields[0].field_key = "new";
  assert.throws(() => resolveCornerWeight(tree), /curb/);
});

test("event ties retain the first adjusted finish and equal classified timestamps retain the latest classification", () => {
  const result = selectEventResult("스키드패드", [
    { result: 8000, cones: 1, oc: 0 }, { result: 10000, cones: 0, oc: 0 },
  ], { cone_penalty: 1 });
  assert.equal(result.result, 8000);
  assert.equal(result.cones, 1);
  assert.equal(selectEventResult("가속", [{ status: "DNF" }, { status: "DSQ" }, { status: "DNS" }]).status, "DSQ");
});

test("a nonpositive raw time cannot displace a finish, even with a cone penalty", () => {
  const entries = { 1: {}, 2: {}, 3: {}, 4: {} };
  const type = "오토크로스";
  const records = [
    { num: 1, result: 12000 }, { num: 2, result: 13000 }, { num: 1, result: 0, cones: 1 },
    { num: 3, result: 0 }, { num: 4, status: "DSQ" },
  ];
  const penalties = { [type]: { cone_penalty: 2 } };
  const events = eventResults([type], [{ records: records.map(r => ({ type, ...r })) }], entries, penalties);
  const score = {
    entries, events, settings: { [type]: { total: 100, finish: 10, cutoff: 150 } }, penalties,
    manualScores: { 1: { report: 2.115, bonus: 4, deduction: 10 } },
    energy: { teams: { 1: { status: "SCORED", score: 9.12 }, 2: { status: "PENDING" } } },
  };
  const scoreCache = scoreTotals(score);
  assert.deepEqual(scoreCache.eventScoreMap[type], { 1: 100, 2: 79.23, 3: null, 4: 0 });
  assert.deepEqual(scoreCache.totalScoreMap, { 1: 105.23, 2: 79.23, 3: 0, 4: 0 });
  const endurance = { 1: { qualified: 1 }, 2: { qualified: 1 }, 3: { qualified: 1 } };
  const { sheets } = buildOfficialScoreWorkbookModel({ score, scoreCache, endurance });
  assert.deepEqual(sheets.find(s => s.name === type).rows[0].values.slice(4, 6), [1, "00:12.000"]);
  assert.deepEqual(sheets.find(s => s.kind === "startingOrder").rows.map(r => r.values.at(-1)),
    ["00:12.000", "00:13.000", "DNS"]);
});

test("a zero endurance time receives finish points but neither a rank nor the reference time", () => {
  const endurance = {
    1: { team_num: 1, qualified: 1, driver1_time: 0, driver2_time: 0 },
    2: { team_num: 2, qualified: 1, driver1_time: 60000, driver2_time: 60000 },
  };
  const records = enduranceResults(Object.values(endurance));
  const score = {
    entries: { 1: {}, 2: {} }, events: [{ type: "내구", records }], penalties: {}, manualScores: {},
    settings: { 내구: { total: 300, finish: 15, cutoff: 150 } },
  };
  const scoreCache = scoreTotals(score);
  assert.deepEqual(scoreCache.totalScoreMap, { 1: 15, 2: 300 });
  const { sheets } = buildOfficialScoreWorkbookModel({ score, endurance, scoreCache });
  assert.deepEqual(sheets.find(s => s.kind === "endurance").rows.map(row => row.values[3]), ["", 1]);
});

test("event points honor cutoff, classification and missing reference times", () => {
  const config = { total: 100, finish: 5, cutoff: 150 };
  assert.deepEqual([1000, 1499, 1500, 1501].map(ms => eventPoints(null, ms, 1000, config)), [100, 5.13, 5, 5]);
  assert.equal(eventPoints("DNF", null, null, config), 0);
  assert.equal(eventPoints(null, 1000, null, config), null);
});

test("endurance stores start and manual penalties once, then applies course penalties once", () => {
  const penalty = { start_delay: 2.5, cone_penalty: 1, oc_penalty: 2 };
  const row = {
    team_num: 7, driver1_time: 12345, driver2_time: 0, driver_change_time: null,
    driver1_start_delay: 1, driver2_penalty: 0.125, driver1_cones: 2, driver2_oc: 1,
  };
  const times = calculateEnduranceTimes(row, penalty);
  assert.deepEqual(times, {
    driving: 12345, delay: 2500, manual: 125, course: 4000, cones: 2, oc: 1,
    penaltyTime: 6625, result: 14970, final: 18970,
  });
  const record = enduranceResults([row], penalty)[7];
  assert.equal(record.result, times.result);
  assert.equal(calculateAdjustedResult("내구", record, penalty), times.final);
  for (const change of [{ driver1_time: null }, { driver2_time: null }, { status: "DSQ" }]) {
    assert.equal(calculateEnduranceTimes({ ...row, ...change }, penalty).final, null);
  }
  assert.equal(calculateEnduranceTimes({ driver1_time: 0, driver2_time: 0 }).final, 0);
});
