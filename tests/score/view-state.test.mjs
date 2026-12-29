import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { usePublication } from "../../competition/modules/score/web/src/composables/usePublication.js";
import { useScoreDraft } from "../../competition/modules/score/web/src/composables/useScoreDraft.js";
import { useEnduranceCells } from "../../competition/modules/score/web/src/composables/useEnduranceCells.js";
import { useScoreYear } from "../../competition/modules/score/web/src/composables/useScoreYear.js";
import { useScoreSnapshot, useTypeColors } from "../../competition/modules/score/web/src/composables/useScoreSnapshot.js";

function deferredRequests() {
  const requests = [];
  function request(...args) {
    const next = Promise.withResolvers();
    requests.push({ ...next, args });
    return next.promise;
  }
  return { requests, request };
}

test("publication GET, PUT and SSE share order across reloads, failures and returning to a year", async () => {
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const errors = [];
  const state = usePublication(year, { read: request, write: request, success: assert.fail, error: e => errors.push(e) });
  const initial = state.load();
  state.accept({ year: 2026, enabled: true });
  requests[0].resolve({ year: 2026, enabled: false });
  await initial;
  assert.equal(state.enabled.value, true);
  const change = state.toggle(false);
  state.accept({ year: 2026, enabled: false });
  state.accept({ year: 2026, enabled: true });
  requests[1].resolve({ year: 2026, enabled: false });
  await change;
  assert.equal(state.enabled.value, true);
  assert.equal(state.loading.value, false);

  const old = state.load();
  year.value = 2025;
  state.reset();
  year.value = 2026;
  const reconnect = state.load();
  requests[2].resolve({ year: 2026, enabled: true });
  await old;
  assert.equal(state.enabled.value, null);
  assert.equal(state.loading.value, true);
  requests[3].reject(new Error());
  await reconnect;
  assert.equal(state.enabled.value, null);
  assert.equal(state.loading.value, false);
  assert.equal(errors.length, 1);
  const retry = state.load();
  requests[4].resolve({ year: 2026, enabled: false });
  await retry;
  assert.equal(state.enabled.value, false);
  const ambiguous = state.toggle(true);
  requests[5].reject(new Error());
  await Promise.resolve();
  requests[6].resolve({ year: 2026, enabled: true });
  await ambiguous;
  assert.equal(state.enabled.value, true);
});

test("continuous refreshes allow in-flight reads to finish and queue just one follow-up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const score = useScoreSnapshot(year, request, assert.fail);
  const initial = score.load();
  score.refresh();
  score.refresh();
  t.mock.timers.tick(400);
  assert.equal(requests.length, 1);
  requests[0].resolve({ entries: { 2: {} } });
  await initial;
  assert.deepEqual(score.entries.value, { 2: {} });
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
  score.acceptSetting({ year: 2026, event_type: "가속", setting_key: "total", value: 17 });
  requests[1].resolve({ entries: { 3: { type: "C-Formula" } }, energy: { teams: { 3: {} } } });
  await Promise.resolve();
  assert.equal(score.entries.value[3].type, "C-Formula");
  assert.equal(score.settings.value["가속"].total, 17);
  const empty = score.load();
  requests[2].resolve({ entries: {} });
  await empty;
  assert.deepEqual(score.entries.value, {});
  assert.deepEqual(score.energy.value.teams, {});

  const stale = score.load();
  score.refresh();
  t.mock.timers.tick(250);
  score.reset();
  requests[3].resolve({ entries: { 4: {} } });
  await stale;
  assert.equal(requests.length, 4);
  assert.deepEqual(score.entries.value, {});
});

test("penalties and settings update the selected year immediately and refresh derived results once", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const score = useScoreSnapshot(year, request, assert.fail);
  const penalty = { year: 2025, event_type: "내구", cone_penalty: 2, oc_penalty: 3, start_delay: 4 };
  const setting = { year: 2025, event_type: "내구", setting_key: "total", value: 100 };
  score.acceptPenalty(penalty);
  score.acceptSetting(setting);
  t.mock.timers.tick(250);
  assert.deepEqual(score.penalties.value, {});
  assert.deepEqual(score.settings.value, {});
  assert.equal(requests.length, 0);
  year.value = 2025;
  score.acceptPenalty(penalty);
  score.acceptSetting(setting);
  // Pending editor saves compare the row by identity when their HTTP request
  // completes, even if their own SSE echo arrived first.
  const editing = score.settings.value["내구"];
  const editingPenalty = score.penalties.value["내구"];
  score.acceptPenalty({ ...penalty, cone_penalty: 0 });
  score.acceptSetting({ ...setting, setting_key: "minimum", value: 0 });
  assert.equal(score.settings.value["내구"], editing);
  assert.equal(score.penalties.value["내구"], editingPenalty);
  assert.deepEqual(score.penalties.value["내구"], { cone_penalty: 0, oc_penalty: 3, start_delay: 4 });
  assert.deepEqual(score.settings.value["내구"], { total: 100, minimum: 0 });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(r => r.args), [[2025]]);
  requests[0].resolve({ entries: {} });
});

test("score year selection falls back once and ignores stale year lists and stale completions", async () => {
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const resets = [];
  const years = useScoreYear(year, {
    fetchEntryYears: request, reset: () => resets.push(year.value), load: () => request(year.value), error: assert.fail,
  });
  const first = years.initialize();
  requests[0].resolve([2025, 2024]);
  await Promise.resolve();
  assert.deepEqual(years.availableYears.value, [2025, 2024]);
  assert.equal(year.value, 2025);
  year.value = 2024;
  const changed = years.onYearChange();
  requests[1].resolve();
  await first;
  assert.equal(years.loading.value, true);
  requests[2].resolve();
  await changed;
  assert.equal(years.loading.value, false);
  assert.deepEqual(resets, [2025, 2024]);
  const late = years.initialize();
  years.dispose();
  requests[3].resolve([2027]);
  await late;
  assert.equal(year.value, 2024);
  assert.deepEqual(requests.map(r => r.args), [[], [2025], [2024], []]);
});

test("the palette can retry independently of score refresh and ignores colors from a previous year", async () => {
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const palette = useTypeColors(year, request);
  const initial = palette.load();
  requests[0].reject(new Error());
  await initial;
  const retry = palette.load();
  const joined = palette.load();
  requests[1].resolve([{ name: "EV", color: "red" }]);
  await Promise.all([retry, joined]);
  assert.equal(requests.length, 2);
  assert.deepEqual(palette.colors.value, { EV: "red" });
  const stale = palette.load({ force: true });
  year.value++;
  palette.reset();
  requests[2].resolve([{ name: "EV", color: "blue" }]);
  await stale;
  assert.deepEqual(palette.colors.value, {});
});

test("without SSE a failed second classification restores the first successful save", async () => {
  const { requests, request } = deferredRequests();
  const errors = [];
  const cells = useEnduranceCells(ref(2026), {
    entries: ref({ 1: { id: 10 } }), write: request, refresh() {}, error: e => errors.push(e),
  });
  const first = cells.save(1, "status", "DNF");
  const second = cells.save(1, "status", "DSQ");
  assert.equal(requests.length, 1);
  requests[0].resolve();
  await first;
  assert.equal(cells.rows.value[1].status, "DSQ");
  requests[1].reject(new Error());
  assert.equal(await second, false);
  assert.equal(cells.rows.value[1]?.status, "DNF");
  assert.equal(errors.length, 1);
});

test("endurance rollback stays inside its own team, year, cell and edit generation", async () => {
  const year = ref(2026);
  const { requests, request } = deferredRequests();
  const errors = [];
  let refreshes = 0;
  const cells = useEnduranceCells(year, {
    entries: ref({ 1: { id: 10 }, 2: { id: 20 } }),
    read: request, write: request, refresh: () => refreshes++, error: e => errors.push(e),
  });
  const load = cells.load();
  cells.receive({ year: 2026, team_num: 1, field: "status", value: "DSQ" });
  requests[0].resolve({ 1: { status: "DNF", driver1_time: 42 } });
  await load;
  assert.deepEqual(cells.rows.value[1], { status: "DSQ", driver1_time: 42 });

  const first = cells.save(1, "status", "DNF");
  const second = cells.save(1, "status", null);
  const other = cells.save(1, "driver1_time", 70);
  assert.equal(requests[2].args[2], "driver1_time");
  requests[1].reject(new Error());
  await first;
  assert.equal(cells.rows.value[1].status, null);
  requests[3].resolve();
  assert.equal(await second, true);
  assert.equal(refreshes, 1);
  cells.receive({ year: 2026, team_num: 1, field: "driver1_time", value: 60 });
  requests[2].reject(new Error());
  assert.equal(await other, false);
  assert.equal(cells.rows.value[1].driver1_time, 60);

  const old = cells.save(1, "status", "DSQ");
  const missing = cells.save(2, "driver1_time", 1);
  year.value = 2025;
  cells.reset();
  cells.receive({ year: 2025, team_num: 1, field: "status", value: "DNS" });
  requests[4].reject(new Error());
  requests[5].reject(new Error());
  await Promise.all([old, missing]);
  assert.deepEqual(cells.rows.value, { 1: { status: "DNS" } });
  assert.equal(errors.length, 1);
  assert.equal(refreshes, 1);
});

test("drafts survive streamed score or type changes and clear on renumber, replacement or removal", () => {
  const rows = ref([{ num: 7, id: 41 }]);
  const draft = useScoreDraft(rows);
  for (const next of [[{ num: 7, id: 42 }], [{ num: 8, id: 41 }], []]) {
    rows.value = [{ num: 7, id: 41 }];
    draft.focus(7, "report", { target: { value: "1" } });
    draft.input(7, "report", { target: { value: "12." } });
    rows.value = [{ num: 7, id: 41, type: "EV" }];
    assert.equal(draft.display(7, "report", 30), "12.");
    rows.value = next;
    assert.equal(draft.cell.value, null);
    assert.equal(draft.display(7, "report", 30), 30);
  }
});

test("a delayed endurance read or save cannot populate a replacement team's row", async () => {
  const entries = ref({ 7: { id: 41 } });
  const { requests, request } = deferredRequests();
  const cells = useEnduranceCells(ref(2026), {
    entries, read: request, write: request, refresh: assert.fail, error: assert.fail,
  });
  const older = cells.load();
  const save = cells.save(7, "status", "DNF");
  const queued = cells.save(7, "status", "DSQ");
  assert.deepEqual(requests[1].args, [2026, 7, "status", "DNF", 41]);
  entries.value = { 7: { id: 42 } };
  assert.equal(cells.rows.value[7], undefined);
  requests[2].resolve({ 7: { status: "DNS" } });
  requests[0].resolve({ 7: { status: "DSQ" } });
  requests[1].resolve();
  await Promise.all([save, queued, older]);
  assert.equal(requests.length, 3);
  assert.equal(cells.rows.value[7].status, "DNS");
});
