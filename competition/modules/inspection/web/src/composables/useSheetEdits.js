import { nextTick, onScopeDispose, ref, watch } from "vue";
import { createSaveQueue, reconcileSaveQueuesAfterReconnect } from "../utils/save-queue.js";
import { nextCounterValue, normalizeCounterInput, normalizeMemo } from "../utils/sheet-helpers.js";

function blankAnswer() {
  return {
    value: "", memo: "",
    answer_updated_at: null, answer_updated_by: "",
    memo_updated_at: null, memo_updated_by: "",
  };
}

export function useSheetEdits({
  year, num, entry, isReadOnly, activeTab, templateItemsById, events,
  fetchSheetData, updateSheetAnswer, updateSheetMemo, error, onTeamLost,
}) {
  const sheetData = ref({ answers: {}, results: {}, inspectors: {} });
  const editingMemo = ref(null);
  const focusedItemId = ref(null);
  let reading;
  let disposed = false;

  function ensureAnswerRecord(id) {
    sheetData.value.answers[id] ??= blankAnswer();
    return sheetData.value.answers[id];
  }

  function forTeam(source, receive) {
    watch(source, update => {
      if (!disposed && update?.year === year && update.team_num === num) receive(update);
    }, { flush: "sync" });
  }

  function categoryUpdate(key, id, value) {
    sheetData.value[key][id] = value;
    if (reading) reading[key][id] = value;
  }

  forTeam(events.lastUpdate, update => categoryUpdate("results", update.category_id, update.result));
  forTeam(events.lastInspectorUpdate, update => categoryUpdate(
    "inspectors", update.category_id, Array.isArray(update.inspectors) ? update.inspectors : [],
  ));

  function fieldQueue({ field, prefix, expected, send, focus, updates, failure }) {
    const states = ref({});
    const timers = new Map();
    const at = `${prefix}_updated_at`;
    const by = `${prefix}_updated_by`;

    function setState(id, state, detail) {
      clearTimeout(timers.get(id));
      timers.delete(id);
      states.value[id] = { state, detail };
      if (state === "saved") {
        timers.set(id, setTimeout(() => {
          delete states.value[id];
          timers.delete(id);
        }, 1500));
      }
    }

    function accept(id, data, own = false) {
      const patch = {
        [at]: data.updated_at ?? data[at] ?? null,
        [by]: data.updated_by ?? data[by] ?? "",
      };
      // A local response may already be followed by a newer pending value.
      if (!own) patch[field] = data[field];
      Object.assign(ensureAnswerRecord(id), patch);
      if (reading) Object.assign(reading.answers[id] ??= {}, patch, { [field]: data[field] });
    }

    const queue = createSaveQueue({
      save: (item_id, request) => send({
        year, team_num: num, team_id: entry.value.id, item_id,
        [field]: request.value, [expected]: request.expected, mutation_id: request.mutationId,
      }),
      onState: setState,
      onSaved: (id, response) => accept(id, response, true),
      responseValue: response => response[field],
      currentValue: current => current[field],
      onStale: (id, current) => {
        accept(id, current);
        error("다른 사용자가 먼저 수정했습니다. 새로고침 후 다시 작성하세요.");
      },
      onError: () => error(failure),
    });

    function acceptRemote(id, data) {
      accept(id, data);
      queue.acceptRemote(id, data[field]);
    }

    forTeam(updates, update => {
      const id = update.item_id;
      if (queue.isOwnMutation(id, update.mutation_id)) return;
      if (focus.value === id || queue.isDirty(id)) queue.rejectForRemote(id, update);
      else acceptRemote(id, update);
    });

    function change(id, value, immediate = false) {
      if (disposed || isReadOnly.value || !entry.value) return;
      const record = ensureAnswerRecord(id);
      const previous = record[field];
      record[field] = value;
      queue.enqueue(id, value, { expected: previous, immediate });
    }

    function dispose(discard) {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      void queue.dispose({ discard });
    }

    return { queue, states, change, dispose, acceptRemote };
  }

  const answer = fieldQueue({
    field: "value", prefix: "answer", expected: "expectedValue", send: updateSheetAnswer,
    focus: focusedItemId, updates: events.lastAnswerUpdate, failure: "응답 저장에 실패했습니다.",
  });
  const memo = fieldQueue({
    field: "memo", prefix: "memo", expected: "expectedMemo", send: updateSheetMemo,
    focus: editingMemo, updates: events.lastMemoUpdate, failure: "메모 저장에 실패했습니다.",
  });

  // The read can finish after later SSE events. Retain just the latest patch
  // for each field while the request is outstanding.
  async function reload(review) {
    const changes = reading = { answers: {}, results: {}, inspectors: {} };
    try {
      const data = await fetchSheetData(year, num);
      if (reading !== changes || disposed) return;
      if (entry.value && entry.value.id !== data.team_id) return onTeamLost();
      for (const [id, patch] of Object.entries(changes.answers)) {
        Object.assign(data.answers[id] ??= blankAnswer(), patch);
      }
      Object.assign(data.results, changes.results);
      Object.assign(data.inspectors, changes.inspectors);
      if (review) {
        // A rejected PASS is not a reconnect. Preserve unrelated and new edits.
        for (const id of Object.keys(review.expectedAnswers).map(Number)) {
          if (!answer.queue.isDirty(id)) answer.acceptRemote(id, data.answers[id] ?? blankAnswer());
        }
        sheetData.value.results[review.categoryId] = data.results[review.categoryId] ?? "";
        return;
      }
      reconcileSaveQueuesAfterReconnect({
        answers: data.answers, itemIds: templateItemsById.value.keys(),
        answerQueue: answer.queue, memoQueue: memo.queue,
      });
      sheetData.value = data;
      return data;
    } catch (cause) {
      if (reading !== changes || disposed) return;
      if (cause?.status === 404) return onTeamLost();
      throw cause;
    } finally {
      if (reading === changes) reading = null;
    }
  }

  watch(events.reconnected, () => {
    if (!disposed && entry.value) reload().catch(() => error("데이터 동기화에 실패했습니다."));
  });

  function dispose(discard = false) {
    if (disposed) return;
    disposed = true;
    reading = null;
    answer.dispose(discard);
    memo.dispose(discard);
  }

  onScopeDispose(() => dispose());

  const getAnswer = id => sheetData.value.answers[id]?.value ?? "";
  const getMemo = id => sheetData.value.answers[id]?.memo ?? "";

  function onCounterInput(id, event) {
    const value = normalizeCounterInput(event.target.value);
    event.target.value = value ?? getAnswer(id);
    if (value !== null) answer.change(id, value);
  }

  function getChecktableValue(id) {
    try {
      return JSON.parse(getAnswer(id)) || {};
    } catch {
      return {};
    }
  }

  function onChecktableToggle(id, row, col) {
    const data = getChecktableValue(id);
    const key = `${row}_${col}`;
    if (data[key]) delete data[key];
    else data[key] = "1";
    answer.change(id, JSON.stringify(data), true);
  }

  function handleAnswerBlur() {
    const id = focusedItemId.value;
    focusedItemId.value = null;
    if (id !== null) answer.queue.flush(id);
  }

  async function startEditMemo(id) {
    if (isReadOnly.value) return;
    editingMemo.value = id;
    await nextTick();
    if (!disposed && editingMemo.value === id) document.querySelector(`[data-memo-item="${id}"]`)?.focus();
  }

  function finishEditMemo(id) {
    const normalized = normalizeMemo(getMemo(id));
    if (normalized !== getMemo(id)) memo.change(id, normalized);
    editingMemo.value = null;
    memo.queue.flush(id);
  }

  watch(activeTab, () => {
    handleAnswerBlur();
    if (editingMemo.value !== null) finishEditMemo(editingMemo.value);
  });

  async function flushAnswers(categoryId, { expectedResult, expectedAnswers }) {
    const ids = Object.keys(expectedAnswers).map(Number);
    const saved = await Promise.all(ids.filter(answer.queue.isDirty).map(answer.queue.flush));
    // A discarded stale write clears the dirty flag without returning a saved answer.
    if (disposed || saved.includes(undefined) || ids.some(answer.queue.isDirty)) return false;
    if ((sheetData.value.results[categoryId] ?? "") !== expectedResult ||
        ids.some(id => getAnswer(id) !== expectedAnswers[id])) {
      error("검차 응답 또는 판정이 변경되었습니다. 다시 확인하세요.");
      return false;
    }
    return true;
  }

  return {
    sheetData, reload, discard: () => dispose(true), flushAnswers,
    focusedItemId, editingMemo, answerSaveStates: answer.states, memoSaveStates: memo.states,
    getAnswer, getMemo, getChecktableValue, onChecktableToggle,
    getAnswerUpdatedAt: id => sheetData.value.answers[id]?.answer_updated_at ?? null,
    getAnswerUpdatedBy: id => sheetData.value.answers[id]?.answer_updated_by ?? "",
    getMemoUpdatedAt: id => sheetData.value.answers[id]?.memo_updated_at ?? null,
    getMemoUpdatedBy: id => sheetData.value.answers[id]?.memo_updated_by ?? "",
    retryAnswer: answer.queue.retry, retryMemo: memo.queue.retry,
    onAnswerChange: answer.change,
    onPassFailToggle: (id, value) => answer.change(id, getAnswer(id) === value ? "" : value, true),
    onCounterChange: (id, delta) => answer.change(id, nextCounterValue(getAnswer(id), delta), true),
    onCounterInput, handleAnswerBlur, startEditMemo, finishEditMemo,
    onMemoInput: (id, event) => memo.change(id, event.target.value),
  };
}
