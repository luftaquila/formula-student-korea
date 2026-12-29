import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { createTestRenderer } from "../helpers/vue-renderer.mjs";
import { useStopwatches } from "../../competition/modules/inspection/web/src/composables/useStopwatches.js";
import { useSheetNavigation } from "../../competition/modules/inspection/web/src/composables/useSheetNavigation.js";
import { useSheetEdits } from "../../competition/modules/inspection/web/src/composables/useSheetEdits.js";
import { useRulePopover } from "../../competition/modules/inspection/web/src/composables/useRulePopover.js";

function mount(t, setup) {
  const frames = new Map();
  const scrolls = [];
  const stored = [];
  let id = 0;
  const window = Object.assign(new EventTarget(), {
    scrollY: 0, innerHeight: 600,
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(token) { frames.delete(token); },
    scrollTo(...args) { scrolls.push(args); },
  });
  const row = { dataset: { itemId: "1" }, getBoundingClientRect: () => ({ top: 200, bottom: 300 }) };
  const document = {
    documentElement: { scrollHeight: 2000 }, querySelector: () => null,
    querySelectorAll: () => [row], getElementById: key => key.startsWith("item-") ? row : null,
  };
  const sessionStorage = { setItem: (...args) => stored.push(args) };
  for (const [key, value] of Object.entries({ window, document, sessionStorage })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  let view;
  const app = createTestRenderer().createApp({
    setup() {
      view = setup();
      return () => null;
    },
  });
  app.mount({ children: [] });
  function advance() {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(fn => fn());
  }
  return { view, app, window, frames, advance, stored, scrolls };
}

test("local stopwatches share a ticking clock and stop updating on disposal", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  const scope = effectScope();
  const readOnly = ref(false);
  const timers = scope.run(() => useStopwatches(readOnly));
  timers.toggleStopwatch(1);
  t.mock.timers.tick(100);
  assert.equal(timers.getStopwatchElapsed(1), 100);
  timers.toggleStopwatch(2);
  timers.resetStopwatch(1);
  t.mock.timers.tick(30);
  assert.equal(timers.getStopwatchElapsed(1), 0);
  assert.equal(timers.getStopwatchElapsed(2), 30);
  readOnly.value = true;
  timers.toggleStopwatch(2);
  assert.equal(timers.isStopwatchRunning(2), true);
  scope.stop();
  t.mock.timers.tick(10);
  assert.equal(timers.getStopwatchElapsed(2), 30);
});

test("Escape returns focus, tab changes close rule popovers and late replies stay detached", async t => {
  const tab = ref(0);
  const delayed = Promise.withResolvers();
  const { view, window, app } = mount(t, () => useRulePopover(tab, () => delayed.promise));
  let focuses = 0;
  const trigger = { focus: () => focuses++ };
  const opened = view.onRulePopoverClick({ id: 1 }, { currentTarget: trigger });
  await nextTick();
  const esc = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  window.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(focuses, 1);
  assert.equal(view.openRulePopoverItemId.value, null);
  await view.onRulePopoverClick({ id: 1 }, { currentTarget: trigger });
  tab.value++;
  await nextTick();
  assert.equal(view.openRulePopoverItemId.value, null);
  app.unmount();
  delayed.reject(new Error("late"));
  await opened;
  assert.equal(view.rulePopoverState(1).error, "");
});

test("manual input cancels navigation during collapse and smooth scroll, including a stalled viewport", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = ref(0);
  const { view, window, app, frames, advance, stored, scrolls } = mount(t, () => useSheetNavigation(tab));
  advance();
  view.memoOpen.value = true;
  await view.scrollToMemoItem({ id: 3 });
  window.dispatchEvent(new Event("wheel"));
  t.mock.timers.tick(500);
  advance();
  assert.equal(scrolls.length, 0);
  assert.equal(view.highlightedStatusItemId.value, "1");
  await view.scrollToItem(4);
  assert.equal(view.highlightedStatusItemId.value, "4");
  // aria-current follows the viewport, even while the target is highlighted.
  assert.equal(view.currentViewportItemId.value, "1");
  window.dispatchEvent(new Event("pointerdown"));
  advance();
  assert.equal(view.highlightedStatusItemId.value, "1");
  await view.scrollToItem(3);
  for (let i = 0; i < 40; i++) advance();
  assert.equal(frames.size, 0);
  assert.equal(view.highlightedStatusItemId.value, "1");
  window.dispatchEvent(new Event("scroll"));
  view.restoreScroll(50);
  app.unmount();
  t.mock.timers.tick(500);
  advance();
  assert.equal(scrolls.length, 2);
  assert.equal(frames.size, 0);
  assert.equal(stored.length, 0);
});

function editing(t, updateSheetAnswer) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scope = effectScope();
  t.after(() => scope.stop());
  const events = Object.fromEntries([
    "lastUpdate", "lastInspectorUpdate", "lastAnswerUpdate", "lastMemoUpdate", "reconnected",
  ].map(key => [key, ref(null)]));
  const reads = [];
  const writes = [];
  const errors = [];
  const activeTab = ref(0);
  const write = async data => {
    writes.push(data);
    return { ...data, updated_at: "now", updated_by: "official" };
  };
  const view = scope.run(() => useSheetEdits({
    year: 2026, num: 7, entry: ref({ id: 13 }), activeTab, events,
    templateItemsById: ref(new Map([[1, {}]])), isReadOnly: ref(false),
    updateSheetAnswer: updateSheetAnswer ?? write, updateSheetMemo: write,
    error: message => errors.push(message),
    fetchSheetData: () => {
      reads.push(Promise.withResolvers());
      return reads.at(-1).promise;
    },
    onTeamLost: () => view.discard(),
  }));
  return { view, activeTab, events, writes, errors, reads };
}

function sheet(answers = {}) {
  return { team_id: 13, answers, results: {}, inspectors: {} };
}

test("a stale answer blocks the pending PASS even if another inspector saved the same value", async t => {
  const save = Promise.withResolvers();
  const { view } = editing(t, () => save.promise);
  view.onPassFailToggle(1, "PASS");
  const review = { expectedResult: "", expectedAnswers: { 1: "PASS" } };
  const pending = view.flushAnswers(3, review);
  save.reject({ status: 409, data: { code: "INSPECTION_STALE_WRITE", current: { value: "PASS" } } });
  assert.equal(await pending, false);
  assert.equal(await view.flushAnswers(3, review), true);
});

test("a conflict from the previous tab does not block the current category's PASS", async t => {
  const earlier = Promise.withResolvers();
  const { view, activeTab } = editing(t, data => data.item_id === 1 ? earlier.promise : Promise.resolve(data));
  view.onPassFailToggle(1, "PASS");
  activeTab.value++;
  await nextTick();
  view.onAnswerChange(2, "123");
  const pending = view.flushAnswers(4, { expectedResult: "", expectedAnswers: { 2: "123" } });
  earlier.reject({ status: 409, data: { code: "INSPECTION_STALE_WRITE", current: { value: "FAIL" } } });
  assert.equal(await pending, true);
  assert.equal(view.getAnswer(1), "FAIL");
  assert.equal(view.getAnswer(2), "123");
});

test("an untouched answer or category result changed during a pending PASS requires review", async t => {
  const save = Promise.withResolvers();
  const { view, events } = editing(t, () => save.promise);
  const team = { year: 2026, team_num: 7 };
  events.lastAnswerUpdate.value = { ...team, item_id: 2, value: "PASS" };
  view.onPassFailToggle(1, "PASS");
  const review = { expectedResult: "", expectedAnswers: { 1: "PASS", 2: "PASS" } };
  const pending = view.flushAnswers(3, review);
  events.lastAnswerUpdate.value = { ...team, item_id: 2, value: "FAIL" };
  save.resolve({ value: "PASS" });
  assert.equal(await pending, false);
  review.expectedAnswers[2] = "FAIL";
  const retry = view.flushAnswers(3, review);
  events.lastUpdate.value = { ...team, category_id: 3, result: "FAIL" };
  assert.equal(await retry, false);
  review.expectedResult = "FAIL";
  assert.equal(await view.flushAnswers(3, review), true);
});

test("a tab switch flushes a pending edit with the original team ID and preserves the memo separately", async t => {
  const { view, activeTab, writes, events, errors } = editing(t);
  view.focusedItemId.value = 1;
  view.onAnswerChange(1, "alpha");
  view.onAnswerChange(1, "beta");
  view.onMemoInput(1, { target: { value: "note" } });
  activeTab.value++;
  await nextTick();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value, "beta");
  assert.equal(writes[0].expectedValue, "");
  assert.equal(writes[0].team_id, 13);
  assert.equal(view.focusedItemId.value, null);
  t.mock.timers.tick(300);
  await nextTick();
  assert.equal(writes[1].memo, "note");
  assert.equal(writes[1].expectedMemo, "");
  assert.equal(view.getAnswerUpdatedBy(1), "official");
  events.lastAnswerUpdate.value = writes[0];
  assert.deepEqual(errors, []);
  view.onAnswerChange(1, "gamma");
  events.lastAnswerUpdate.value = { year: 2025, team_num: 7, item_id: 1, value: "ignore" };
  assert.equal(view.getAnswer(1), "gamma");
  events.lastAnswerUpdate.value = { year: 2026, team_num: 7, item_id: 1, value: "other", updated_by: "remote" };
  assert.equal(view.getAnswer(1), "other");
  assert.equal(view.getAnswerUpdatedBy(1), "remote");
  assert.equal(view.getMemo(1), "note");
  assert.equal(errors.length, 1);
  t.mock.timers.tick(500);
  assert.equal(writes.length, 2);
});

test("reloading a rejected PASS preserves edits made while the request was in flight", async t => {
  const { view, reads, writes } = editing(t);
  const pending = view.reload({ categoryId: 3, expectedAnswers: { 1: "PASS" } });
  view.onMemoInput(1, { target: { value: "note" } });
  view.onAnswerChange(2, "new answer");
  reads[0].resolve({ ...sheet({ 1: { value: "FAIL", memo: "" } }), results: { 3: "FAIL" } });
  await pending;
  assert.equal(view.getAnswer(1), "FAIL");
  assert.equal(view.sheetData.value.results[3], "FAIL");
  t.mock.timers.tick(300);
  assert.deepEqual(writes.map(w => w.memo ?? w.value), ["note", "new answer"]);
});

test("reconnect discards dirty values while retaining newer SSE fields and ignoring a late snapshot", async t => {
  const { view, reads, events, writes, errors } = editing(t);
  view.onAnswerChange(1, "local");
  const obsolete = view.reload();
  events.reconnected.value = 1;
  await nextTick();
  const data = { year: 2026, team_num: 7, item_id: 1, category_id: 2 };
  events.lastMemoUpdate.value = { ...data, memo: "newer", updated_by: "second" };
  events.lastInspectorUpdate.value = { ...data, inspectors: ["staff"] };
  events.lastUpdate.value = { ...data, result: "FAIL" };
  reads[1].resolve(sheet({ 1: { value: "server", answer_updated_by: "first", memo: "outdated" } }));
  await nextTick();
  reads[0].resolve(sheet());
  await obsolete;
  assert.equal(view.getAnswer(1), "server");
  assert.equal(view.getAnswerUpdatedBy(1), "first");
  assert.equal(view.getMemo(1), "newer");
  assert.equal(view.getMemoUpdatedBy(1), "second");
  assert.equal(view.sheetData.value.results[2], "FAIL");
  assert.deepEqual(view.sheetData.value.inspectors[2], ["staff"]);
  assert.equal(errors.length, 1);
  view.onAnswerChange(1, "different team");
  const replaced = view.reload();
  reads[2].resolve({ ...sheet(), team_id: 55 });
  await replaced;
  t.mock.timers.tick(300);
  assert.deepEqual(writes, []);
});
