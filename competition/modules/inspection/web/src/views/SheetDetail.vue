<script setup>
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from "vue";
import { useRouter, useRoute } from "vue-router";
import {
  fetchEntries,
  fetchVehicleTypes,
  fetchSheetTemplate,
  fetchSheetData,
  updateSheetAnswer,
  updateSheetMemo,
  updateSheetCategoryResult,
  fetchSheetRuleContent,
  sheetRuleLink,
} from "../api";
import { useNotification } from "@shared/browser/useNotification.js";
import { useSSE } from "../composables/useSSE";
import { createSaveQueue, emptyServerRecord, reconcileSaveQueuesAfterReconnect } from "../utils/save-queue";
import { ruleDocumentLabel, sanitizeRuleContentHtml } from "../utils/rule-text";
import { createCalculationEvaluator, formatCalculationValue } from "../../../lib/calculations.mjs";
import { isCompetitionPreparationYear } from "@shared/common/competition-year.mjs";

const { error } = useNotification();
const router = useRouter();
const route = useRoute();
const { lastUpdate, lastInspectorUpdate, lastAnswerUpdate, lastMemoUpdate, lastEntriesUpdate, reconnected } = useSSE();

const year = Number(route.params.year);
const num = Number(route.params.num);

const entry = ref(null);
const typeColorMap = ref({});
const template = ref([]);
const sheetData = ref({ answers: {}, results: {}, inspectors: {} });
const loading = ref(true);
const storedTab = Number(sessionStorage.getItem("inspectionActiveTab")) || 0;
const activeTab = ref(storedTab);
const tabsRef = ref(null);

watch(activeTab, (val) => {
  sessionStorage.setItem("inspectionActiveTab", val);
  scrollActiveTabIntoView();
});

function scrollActiveTabIntoView() {
  nextTick(() => {
    const tab = tabsRef.value?.children[activeTab.value];
    if (tab) tab.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  });
}

const isReadOnly = computed(() => !isCompetitionPreparationYear(year));

// 이 팀의 차량 유형에 해당하는 카테고리만 남긴다. 유형이 없는 팀은 제외 대상이 없으므로 전체를 본다.
const visibleCategories = computed(() => {
  const type = entry.value?.type;
  if (!type) return template.value;
  return template.value.filter(cat => !(cat.excluded_types || []).includes(type));
});

const templateItemsById = computed(() => {
  const items = new Map();
  for (const cat of template.value) {
    for (const sub of cat.subcategories || []) {
      for (const group of sub.groups || []) {
        for (const item of group.items || []) items.set(Number(item.id), item);
      }
    }
  }
  return items;
});

const calculationResults = computed(() => {
  const items = Array.from(templateItemsById.value.values());
  const evaluator = createCalculationEvaluator(items, (itemId) => sheetData.value.answers[itemId]?.value ?? "");
  const results = new Map();
  for (const item of items) {
    if (item.calculation) results.set(item.id, evaluator.evaluate(item));
  }
  return results;
});

function getCalculationResult(item) {
  return calculationResults.value.get(item.id) || { status: "missing" };
}

function getCalculationText(item) {
  return formatCalculationValue(getCalculationResult(item));
}

function getCalculationHint(item) {
  const status = getCalculationResult(item).status;
  if (status === "missing" || status === "missing_source") return "원본 값 입력 후 계산됩니다.";
  if (status === "out_of_range") return "설정된 구간을 벗어났습니다.";
  if (status === "cycle") return "계산 설정에 순환 참조가 있습니다.";
  return status === "invalid" ? "원본 값이 올바른 숫자가 아닙니다." : "";
}

const rulePopoverStates = ref({});
const RULE_POPOVER_GAP = 8;
const openRulePopoverItemId = ref(null);
let rulePopoverTrigger = null;
let rulePopoverViewportWidth = null;
let rulePopoverOpenedAtScrollY = 0;
let rulePopoverHasScrolled = false;

function rulePopoverId(itemId) {
  return `rule-popover-${itemId}`;
}

function rulePopoverState(itemId) {
  return rulePopoverStates.value[itemId] || { loading: false, error: "", rules: [] };
}

function closeRulePopover({ restoreFocus = false } = {}) {
  const trigger = rulePopoverTrigger;
  openRulePopoverItemId.value = null;
  rulePopoverTrigger = null;
  rulePopoverViewportWidth = null;
  rulePopoverHasScrolled = false;
  if (restoreFocus) trigger?.focus();
}

function onRulePopoverDocumentClick(event) {
  if (openRulePopoverItemId.value === null) return;
  const popover = document.getElementById(rulePopoverId(openRulePopoverItemId.value));
  if (popover?.contains(event.target) || rulePopoverTrigger?.contains(event.target)) return;
  closeRulePopover();
}

function onRulePopoverKeydown(event) {
  if (event.key === "Escape" && openRulePopoverItemId.value !== null) {
    event.preventDefault();
    closeRulePopover({ restoreFocus: true });
  }
}

function positionOpenRulePopover() {
  if (openRulePopoverItemId.value === null || !rulePopoverTrigger?.isConnected) return;
  const viewportWidth = document.documentElement.clientWidth;
  if (viewportWidth === rulePopoverViewportWidth) return;
  positionRulePopover(openRulePopoverItemId.value, rulePopoverTrigger);
}

async function loadRulePopover(item) {
  const current = rulePopoverState(item.id);
  if (current.loading || current.rules.length) return;
  rulePopoverStates.value = {
    ...rulePopoverStates.value,
    [item.id]: { loading: true, error: "", rules: [] },
  };
  try {
    const payload = await fetchSheetRuleContent(item.id);
    if (!Array.isArray(payload?.rules)) {
      throw new Error("규정 원문 응답이 올바르지 않습니다.");
    }
    const rules = payload.rules.map((rule) => {
      const contentHtml = sanitizeRuleContentHtml(rule.content_html);
      if (!contentHtml) throw new Error("규정 원문에서 연결된 조항을 찾을 수 없습니다.");
      return { ...rule, contentHtml, referenceIndex: rule.reference_index };
    });
    rulePopoverStates.value = {
      ...rulePopoverStates.value,
      [item.id]: { loading: false, error: "", rules },
    };
  } catch (cause) {
    rulePopoverStates.value = {
      ...rulePopoverStates.value,
      [item.id]: {
        loading: false,
        error: cause?.message || "규정 원문을 불러올 수 없습니다.",
        rules: [],
      },
    };
  }
}

function positionRulePopover(itemId, trigger) {
  const popover = document.getElementById(rulePopoverId(itemId));
  if (!popover || openRulePopoverItemId.value !== String(itemId)) return;
  const triggerRect = trigger.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = document.documentElement.clientHeight;
  const edge = 12;
  const gap = RULE_POPOVER_GAP;
  const progressRect = document.querySelector(".inspection-progress")?.getBoundingClientRect();
  const protectedTop = progressRect && progressRect.bottom > edge && progressRect.top < viewportHeight
    ? Math.min(viewportHeight - edge, progressRect.bottom + gap)
    : edge;
  const desiredHeight = Math.min(480, popover.scrollHeight + 2);
  const belowTop = Math.max(protectedTop, triggerRect.bottom + gap);
  const belowSpace = Math.max(0, viewportHeight - edge - belowTop);
  const aboveBottom = Math.max(protectedTop, triggerRect.top - gap);
  const aboveSpace = Math.max(0, aboveBottom - protectedTop);
  const placeBelow = desiredHeight <= belowSpace
    || (desiredHeight > aboveSpace && belowSpace >= aboveSpace);
  const availableHeight = placeBelow ? belowSpace : aboveSpace;
  popover.style.maxHeight = `${Math.min(480, availableHeight)}px`;
  const popoverRect = popover.getBoundingClientRect();
  const left = Math.min(
    Math.max(edge, triggerRect.right - popoverRect.width),
    viewportWidth - popoverRect.width - edge,
  );
  const top = placeBelow
    ? belowTop
    : Math.max(protectedTop, aboveBottom - popoverRect.height);
  popover.style.left = `${left + window.scrollX}px`;
  popover.style.top = `${top + window.scrollY}px`;
  rulePopoverViewportWidth = viewportWidth;
}

async function onRulePopoverClick(item, event) {
  const trigger = event.currentTarget;
  const itemId = String(item.id);
  if (openRulePopoverItemId.value === itemId) {
    closeRulePopover();
    return;
  }
  openRulePopoverItemId.value = itemId;
  rulePopoverTrigger = trigger;
  rulePopoverOpenedAtScrollY = window.scrollY;
  rulePopoverHasScrolled = false;
  await nextTick();
  positionRulePopover(item.id, trigger);
  await loadRulePopover(item);
  await nextTick();
  if (openRulePopoverItemId.value === itemId && !rulePopoverHasScrolled) {
    positionRulePopover(item.id, trigger);
  }
}

// 탭 번호는 템플릿 원본 순서를 따른다 — 유형별로 숨겨진 카테고리가 있어도
// 인쇄된 시트의 번호와 어긋나지 않게 한다.
const catNumById = computed(() =>
  Object.fromEntries(template.value.map((cat, idx) => [cat.id, catNum(idx)]))
);

const currentCategory = computed(() => visibleCategories.value[activeTab.value] || null);

function selectRequestedCategory() {
  const requestedId = Number(route.query.category);
  if (!Number.isInteger(requestedId) || requestedId <= 0) return false;
  const index = visibleCategories.value.findIndex(category => Number(category.id) === requestedId);
  if (index < 0) return false;
  activeTab.value = index;
  return true;
}

onMounted(async () => {
  let categoryRequested = false;
  try {
    const [entries, tmpl, data, vtList] = await Promise.all([
      fetchEntries(year),
      fetchSheetTemplate(year),
      fetchSheetData(year, num),
      fetchVehicleTypes(year).catch(() => []),
    ]);
    entry.value = entries[num] || { univ: "?", team: "?" };
    template.value = tmpl;
    sheetData.value = data;
    typeColorMap.value = Object.fromEntries(vtList.map(v => [v.name, v.color]));
    categoryRequested = selectRequestedCategory();
  } catch (e) {
    error("데이터를 가져올 수 없습니다.");
  }
  loading.value = false;
  const savedY = categoryRequested ? 0 : Number(sessionStorage.getItem("inspectionScrollY")) || 0;
  await nextTick();
  scrollActiveTabIntoView();
  requestAnimationFrame(() => {
    window.scrollTo(0, savedY);
    scheduleCurrentViewportItemUpdate();
  });
});

// 팀 목록과 동일한 유형 배지 색상 규칙 (등록되지 않은 유형은 blue로 폴백)
function getTypeColor(type) {
  if (!type) return "blue";
  return typeColorMap.value[type] || "blue";
}

function getAnswer(itemId) {
  return sheetData.value.answers[itemId]?.value ?? "";
}

function getMemo(itemId) {
  return sheetData.value.answers[itemId]?.memo ?? "";
}

function getAnswerUpdatedAt(itemId) {
  return sheetData.value.answers[itemId]?.answer_updated_at ?? null;
}

function getAnswerUpdatedBy(itemId) {
  return sheetData.value.answers[itemId]?.answer_updated_by ?? "";
}

function getMemoUpdatedAt(itemId) {
  return sheetData.value.answers[itemId]?.memo_updated_at ?? null;
}

function getMemoUpdatedBy(itemId) {
  return sheetData.value.answers[itemId]?.memo_updated_by ?? "";
}

// 재조회 도중의 입력과 SSE는 응답·메모를 따로 보존한다.
let pendingUpdates = null;
const pendingVerdicts = new Map();

function patchAnswer(itemId, patch) {
  Object.assign(sheetData.value.answers[itemId] ??= emptyServerRecord(), patch);
  if (pendingUpdates) Object.assign(pendingUpdates.answers[itemId] ??= {}, patch);
}

function setCategoryResult(catId, result) {
  pendingVerdicts.delete(catId);
  sheetData.value.results[catId] = result;
  if (pendingUpdates) pendingUpdates.results[catId] = result;
}

function getCategoryResult(catId) {
  return sheetData.value.results[catId] ?? "";
}

function getInspectors(catId) {
  const inspectors = sheetData.value.inspectors[catId];
  return Array.isArray(inspectors) ? inspectors : [];
}

const answerSaveStates = ref({});
const memoSaveStates = ref({});
const saveStateTimers = new Map();

function setSaveState(target, itemId, state, detail) {
  const timerKey = `${target === answerSaveStates ? "answer" : "memo"}-${itemId}`;
  clearTimeout(saveStateTimers.get(timerKey));
  target.value = { ...target.value, [itemId]: { state, detail } };
  if (state === "saved") {
    saveStateTimers.set(timerKey, setTimeout(() => {
      if (target.value[itemId]?.state === "saved") {
        target.value = { ...target.value, [itemId]: { state: "idle", detail: null } };
      }
      saveStateTimers.delete(timerKey);
    }, 1500));
  }
}

function applyAnswer(itemId, data, value = data.value) {
  patchAnswer(itemId, { value, answer_updated_at: data.updated_at ?? null, answer_updated_by: data.updated_by ?? "" });
}

function applyMemo(itemId, data, memo = data.memo) {
  patchAnswer(itemId, { memo, memo_updated_at: data.updated_at ?? null, memo_updated_by: data.updated_by ?? "" });
}

const answerQueue = createSaveQueue({
  save: (itemId, request) => updateSheetAnswer({
    year,
    team_num: num,
    item_id: itemId,
    value: request.value,
    expectedValue: request.expected,
    mutation_id: request.mutationId,
  }),
  onState: (itemId, state, detail) => setSaveState(answerSaveStates, itemId, state, detail),
  onSaved: (itemId, response) => applyAnswer(itemId, response, getAnswer(itemId)),
  responseValue: response => response.value,
  currentValue: current => current.value,
  onStale: (itemId, current) => {
    applyAnswer(itemId, current);
    error("다른 사용자가 먼저 수정했습니다. 새로고침 후 다시 작성하세요.");
  },
  onError: () => error("응답 저장에 실패했습니다."),
});

const memoQueue = createSaveQueue({
  save: (itemId, request) => updateSheetMemo({
    year,
    team_num: num,
    item_id: itemId,
    memo: request.value,
    expectedMemo: request.expected,
    mutation_id: request.mutationId,
  }),
  onState: (itemId, state, detail) => setSaveState(memoSaveStates, itemId, state, detail),
  onSaved: (itemId, response) => applyMemo(itemId, response, getMemo(itemId)),
  responseValue: response => response.memo,
  currentValue: current => current.memo,
  onStale: (itemId, current) => {
    applyMemo(itemId, current);
    error("다른 사용자가 먼저 수정했습니다. 새로고침 후 다시 작성하세요.");
  },
  onError: () => error("메모 저장에 실패했습니다."),
});

function onAnswerChange(itemId, value, immediate = false) {
  const expected = getAnswer(itemId);
  patchAnswer(itemId, { value });
  answerQueue.enqueue(itemId, value, { expected, immediate });
}

function onPassFailToggle(itemId, val) {
  onAnswerChange(itemId, getAnswer(itemId) === val ? "" : val, true);
}

function onCounterChange(itemId, delta) {
  if (isReadOnly.value) return;
  onAnswerChange(itemId, nextCounterValue(getAnswer(itemId), delta), true);
}

function onCounterInput(itemId, event) {
  const newVal = normalizeCounterInput(event.target.value);
  if (newVal === null) {
    event.target.value = getAnswer(itemId);
    return;
  }
  event.target.value = newVal;
  onAnswerChange(itemId, newVal);
}

function onMemoChange(itemId, memo) {
  const expected = getMemo(itemId);
  patchAnswer(itemId, { memo });
  memoQueue.enqueue(itemId, memo, { expected });
}

async function onCategoryResultToggle(catId, val) {
  const current = getCategoryResult(catId);
  const newVal = current === val ? "" : val;
  if (newVal === "PASS" && !inspectionStatusMap.value.complete) {
    error("모든 문항을 입력한 뒤 PASS할 수 있습니다.");
    return;
  }
  const categoryName = template.value.find(cat => Number(cat.id) === Number(catId))?.name || "카테고리";
  const action = newVal ? `${newVal} 상태로 변경` : `${current} 상태 해제`;
  if (!confirm(`"${categoryName}" 카테고리를 ${action}하시겠습니까?`)) return;
  const review = newVal === "PASS"
    ? { expectedResult: current, expectedAnswers: inspectionStatusMap.value.values }
    : null;
  // 판정이 원래 값으로 돌아와도 후속 클릭이나 SSE보다 앞선 응답은 적용하지 않는다.
  const request = { year, team_num: num, category_id: catId, result: newVal, ...review };
  pendingVerdicts.set(catId, request);
  const isCurrent = () => pendingVerdicts.get(catId) === request;
  try {
    if (review) {
      await answerQueue.flushAll();
      if (!isCurrent()) return;
    }
    // 재연결 조회로 교체된 판정 목록에도 이전 응답을 덮어쓰지 않는다.
    const results = sheetData.value.results;
    await updateSheetCategoryResult(request);
    if (isCurrent() && sheetData.value.results === results) setCategoryResult(catId, newVal);
  } catch (e) {
    error(e.status === 409 ? e.message : "저장에 실패했습니다.");
    if (review && e.status === 409) await refreshReviewedCategory(catId, request);
  } finally {
    if (isCurrent()) pendingVerdicts.delete(catId);
  }
}

async function refreshReviewedCategory(catId, request) {
  try {
    const results = sheetData.value.results;
    const data = await fetchSheetData(year, num);
    if (sheetData.value.results !== results) return;
    if (pendingVerdicts.get(catId) === request) setCategoryResult(catId, data.results[catId] ?? "");
    for (const [id, value] of Object.entries(request.expectedAnswers)) {
      const itemId = Number(id);
      if (answerQueue.isDirty(itemId) || getAnswer(itemId) !== value) continue;
      const answer = data.answers[itemId] ?? emptyServerRecord();
      applyAnswer(itemId, {
        value: answer.value, updated_at: answer.answer_updated_at, updated_by: answer.answer_updated_by,
      });
    }
  } catch {
    error("변경된 검차 내용을 불러오지 못했습니다. 새로고침 후 다시 확인하세요.");
  }
}

// Click-to-edit memo
const editingMemo = ref(null);
const focusedItemId = ref(null);

function handleAnswerBlur() {
  const prev = focusedItemId.value;
  focusedItemId.value = null;
  if (prev !== null) answerQueue.flush(prev);
}

function startEditMemo(itemId) {
  if (isReadOnly.value) return;
  editingMemo.value = itemId;
  nextTick(() => {
    const textarea = document.querySelector(`[data-memo-item="${itemId}"]`);
    if (!textarea) return;
    textarea.focus();
  });
}

function onMemoInput(itemId, event) {
  onMemoChange(itemId, event.target.value);
}

function finishEditMemo(itemId) {
  const memo = getMemo(itemId);
  const normalizedMemo = normalizeMemo(memo);
  if (normalizedMemo !== memo) onMemoChange(itemId, normalizedMemo);
  editingMemo.value = null;
  memoQueue.flush(itemId);
}

function retryAnswer(itemId) {
  answerQueue.retry(itemId);
}

function retryMemo(itemId) {
  memoQueue.retry(itemId);
}

// ---- Numbering ----
import {
  catNum,
  subNum,
  grpNum,
  itemNum,
  getChecktableConfig,
  nextCounterValue,
  normalizeCounterInput,
  normalizeMemo,
  formatStopwatchElapsed,
  buildInspectionStatusMap,
} from "../utils/sheet-helpers";

// 스톱워치는 검차 편의를 위한 로컬 도구이며 답변으로 저장하지 않는다.
const stopwatchStates = ref({});
const stopwatchNow = ref(Date.now());
let stopwatchInterval = null;

function getStopwatchState(itemId) {
  return stopwatchStates.value[itemId] || { elapsedMs: 0, startedAt: null };
}

function getStopwatchElapsed(itemId) {
  const state = getStopwatchState(itemId);
  return state.elapsedMs + (state.startedAt ? Math.max(0, stopwatchNow.value - state.startedAt) : 0);
}

function isStopwatchRunning(itemId) {
  return getStopwatchState(itemId).startedAt !== null;
}

function syncStopwatchInterval() {
  const hasRunningStopwatch = Object.values(stopwatchStates.value).some(state => state.startedAt !== null);
  if (hasRunningStopwatch && stopwatchInterval === null) {
    stopwatchInterval = window.setInterval(() => {
      stopwatchNow.value = Date.now();
    }, 10);
  } else if (!hasRunningStopwatch && stopwatchInterval !== null) {
    window.clearInterval(stopwatchInterval);
    stopwatchInterval = null;
  }
}

function toggleStopwatch(itemId) {
  if (isReadOnly.value) return;
  const now = Date.now();
  const state = getStopwatchState(itemId);
  stopwatchNow.value = now;
  stopwatchStates.value = {
    ...stopwatchStates.value,
    [itemId]: state.startedAt === null
      ? { elapsedMs: state.elapsedMs, startedAt: now }
      : { elapsedMs: state.elapsedMs + Math.max(0, now - state.startedAt), startedAt: null },
  };
  syncStopwatchInterval();
}

function resetStopwatch(itemId) {
  if (isReadOnly.value) return;
  stopwatchNow.value = Date.now();
  stopwatchStates.value = {
    ...stopwatchStates.value,
    [itemId]: { elapsedMs: 0, startedAt: null },
  };
  syncStopwatchInterval();
}

// ---- Simple markdown rendering ----
function renderMd(text) {
  if (!text) return "";
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = esc.split("\n");
  let html = "";
  let inList = false;
  for (const line of lines) {
    const bullet = line.match(/^[\*\-]\s+(.*)/);
    if (bullet) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${inline(bullet[1])}</li>`;
    } else {
      if (inList) { html += "</ul>"; inList = false; }
      if (html) html += "<br>";
      html += inline(line);
    }
  }
  if (inList) html += "</ul>";
  return html;
}
function inline(t) {
  return t.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

// ---- Item status map ----
const outlineOpen = ref(false);
const inspectionStatusMap = computed(() => buildInspectionStatusMap(
  currentCategory.value,
  sheetData.value.answers,
));
const currentViewportItemId = ref(null);
const navigationStatusItemId = ref(null);
const highlightedStatusItemId = computed(() => navigationStatusItemId.value || currentViewportItemId.value);

const statusLegend = computed(() => [
  { state: "pass", label: "PASS", count: inspectionStatusMap.value.counts.pass },
  { state: "fail", label: "FAIL", count: inspectionStatusMap.value.counts.fail },
  { state: "na", label: "N/A", count: inspectionStatusMap.value.counts.na },
  { state: "answered", label: "입력", count: inspectionStatusMap.value.counts.answered },
  { state: "unanswered", label: "미입력", count: inspectionStatusMap.value.counts.unanswered },
]);

function statusLabel(state) {
  return statusLegend.value.find(entry => entry.state === state)?.label || state;
}

function statusItemLabel(sub, group, item) {
  return `${sub.number}-${group.number} ${item.number} ${item.name}: ${statusLabel(item.state)}`;
}

function statusItems(state) {
  return inspectionStatusMap.value.subcategories.flatMap(sub =>
    sub.groups.flatMap(group => group.items
      .filter(item => item.state === state)
      .map(item => ({
        id: item.id,
        num: `${sub.number}-${group.number} ${item.number}`,
        name: item.name,
        sub: sub.name,
        group: group.name,
      }))),
  );
}

const failedOpen = ref(false);
const missingOpen = ref(false);
const failedItems = computed(() => statusItems("fail"));
const unansweredItems = computed(() => statusItems("unanswered"));

const memoOpen = ref(false);
const memoItems = computed(() => {
  const cat = currentCategory.value;
  if (!cat) return [];
  const items = [];
  for (const [si, sub] of (cat.subcategories || []).entries()) {
    for (const [gi, grp] of (sub.groups || []).entries()) {
      for (const [ii, item] of (grp.items || []).entries()) {
        const memo = normalizeMemo(getMemo(item.id));
        if (!memo) continue;
        items.push({
          id: item.id,
          path: `${subNum(si)}-${grpNum(gi)} ${itemNum(ii)} · ${sub.name} › ${grp.name}`,
          name: item.name,
          memo,
        });
      }
    }
  }
  return items;
});

const SUMMARY_COLLAPSE_MS = 220;
const SCROLL_TARGET_GAP = 8;
const SCROLL_POSITION_EPSILON = 1;

function waitForSummaryCollapse(shouldWait) {
  return shouldWait
    ? new Promise((resolve) => window.setTimeout(resolve, SUMMARY_COLLAPSE_MS))
    : Promise.resolve();
}

function scrollBelowProgress(element) {
  const progressHeight = document.querySelector(".inspection-progress")?.getBoundingClientRect().height || 0;
  const elementTop = window.scrollY + element.getBoundingClientRect().top;
  const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const targetTop = Math.min(maxScrollY, Math.max(0, elementTop - progressHeight - SCROLL_TARGET_GAP));
  const willScroll = Math.abs(window.scrollY - targetTop) > 1;
  window.scrollTo({
    top: targetTop,
    behavior: "smooth",
  });
  return willScroll;
}

async function scrollToMemoItem(item) {
  const shouldWait = memoOpen.value;
  memoOpen.value = false;
  outlineOpen.value = false;
  await nextTick();
  await waitForSummaryCollapse(shouldWait);
  await scrollToItem(item.id);
}

function formatUpdatedAt(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function scrollToItem(itemId) {
  const targetItemId = String(itemId);
  navigationStatusItemId.value = targetItemId;
  outlineOpen.value = false;
  failedOpen.value = false;
  missingOpen.value = false;
  await nextTick();
  const el = document.getElementById(`item-${itemId}`);
  if (!el) {
    navigationStatusItemId.value = null;
    return;
  }
  const startY = window.scrollY;
  if (!scrollBelowProgress(el)) {
    finishStatusMapNavigation();
  } else {
    watchStatusMapNavigationEnd(startY);
  }
}

// ---- Checktable helpers ----
function getChecktableValue(itemId) {
  try {
    return JSON.parse(getAnswer(itemId)) || {};
  } catch {
    return {};
  }
}

function onChecktableToggle(itemId, rowIdx, colIdx) {
  const val = getChecktableValue(itemId);
  const key = `${rowIdx}_${colIdx}`;
  if (val[key]) {
    delete val[key];
  } else {
    val[key] = "1";
  }
  onAnswerChange(itemId, JSON.stringify(val), true);
}

// ---- Outline navigation ----
async function scrollToSub(subId) {
  outlineOpen.value = false;
  await nextTick();
  const el = document.getElementById(`sub-${subId}`);
  if (el) scrollBelowProgress(el);
}

async function scrollToGroup(groupId) {
  outlineOpen.value = false;
  await nextTick();
  const el = document.getElementById(`group-${groupId}`);
  if (el) scrollBelowProgress(el);
}

function scrollToTop() {
  outlineOpen.value = false;
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function goBack() {
  router.push("/");
}

// ---- Scroll position persistence ----
let scrollTimer = null;
let currentItemFrame = null;
let navigationSettleFrame = null;
let navigationLastScrollY = 0;
let navigationHasMoved = false;
let navigationStableFrames = 0;
const NAVIGATION_SETTLE_FRAMES = 6;

function finishStatusMapNavigation() {
  if (navigationStatusItemId.value !== null) {
    currentViewportItemId.value = navigationStatusItemId.value;
    navigationStatusItemId.value = null;
  }
  if (navigationSettleFrame !== null) {
    window.cancelAnimationFrame(navigationSettleFrame);
    navigationSettleFrame = null;
  }
}

function checkStatusMapNavigationSettled() {
  navigationSettleFrame = null;
  if (navigationStatusItemId.value === null) return;

  const scrollY = window.scrollY;
  if (Math.abs(scrollY - navigationLastScrollY) > 0.5) {
    navigationLastScrollY = scrollY;
    navigationHasMoved = true;
    navigationStableFrames = 0;
  } else if (navigationHasMoved) {
    navigationStableFrames += 1;
  }

  if (navigationHasMoved && navigationStableFrames >= NAVIGATION_SETTLE_FRAMES) {
    finishStatusMapNavigation();
    return;
  }
  navigationSettleFrame = window.requestAnimationFrame(checkStatusMapNavigationSettled);
}

function watchStatusMapNavigationEnd(startY) {
  if (navigationSettleFrame !== null) window.cancelAnimationFrame(navigationSettleFrame);
  navigationLastScrollY = startY;
  navigationHasMoved = Math.abs(window.scrollY - startY) > 0.5;
  navigationStableFrames = 0;
  navigationSettleFrame = window.requestAnimationFrame(checkStatusMapNavigationSettled);
}

function interruptStatusMapNavigation() {
  if (navigationStatusItemId.value === null) return;
  navigationStatusItemId.value = null;
  if (navigationSettleFrame !== null) {
    window.cancelAnimationFrame(navigationSettleFrame);
    navigationSettleFrame = null;
  }
  updateCurrentViewportItem();
}

function updateCurrentViewportItem() {
  currentItemFrame = null;
  const rows = document.querySelectorAll(".item-row[data-item-id]");
  const progressBottom = document.querySelector(".inspection-progress")?.getBoundingClientRect().bottom || 0;
  const threshold = progressBottom + SCROLL_TARGET_GAP + SCROLL_POSITION_EPSILON;

  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (rows[middle].getBoundingClientRect().bottom <= threshold) low = middle + 1;
    else high = middle;
  }

  const row = rows[low];
  const rect = row?.getBoundingClientRect();
  currentViewportItemId.value = rect && rect.top < window.innerHeight
    ? row.dataset.itemId
    : null;
}

function scheduleCurrentViewportItemUpdate() {
  if (currentItemFrame === null) {
    currentItemFrame = window.requestAnimationFrame(updateCurrentViewportItem);
  }
}

function onScroll() {
  if (openRulePopoverItemId.value !== null
    && Math.abs(window.scrollY - rulePopoverOpenedAtScrollY) > 0.5) {
    rulePopoverHasScrolled = true;
  }
  if (navigationStatusItemId.value === null) {
    scheduleCurrentViewportItemUpdate();
  }
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    sessionStorage.setItem("inspectionScrollY", window.scrollY);
  }, 200);
}

onMounted(() => {
  window.addEventListener("scroll", onScroll);
  window.addEventListener("resize", scheduleCurrentViewportItemUpdate);
  window.addEventListener("resize", positionOpenRulePopover);
  window.addEventListener("pointerdown", interruptStatusMapNavigation, { passive: true });
  window.addEventListener("click", onRulePopoverDocumentClick);
  window.addEventListener("wheel", interruptStatusMapNavigation, { passive: true });
  window.addEventListener("keydown", onRulePopoverKeydown);
  scheduleCurrentViewportItemUpdate();
});

onBeforeUnmount(() => {
  pendingUpdates = null;
  window.removeEventListener("scroll", onScroll);
  window.removeEventListener("resize", scheduleCurrentViewportItemUpdate);
  window.removeEventListener("resize", positionOpenRulePopover);
  window.removeEventListener("pointerdown", interruptStatusMapNavigation);
  window.removeEventListener("click", onRulePopoverDocumentClick);
  window.removeEventListener("wheel", interruptStatusMapNavigation);
  window.removeEventListener("keydown", onRulePopoverKeydown);
  if (currentItemFrame !== null) window.cancelAnimationFrame(currentItemFrame);
  if (navigationSettleFrame !== null) window.cancelAnimationFrame(navigationSettleFrame);
  if (stopwatchInterval !== null) window.clearInterval(stopwatchInterval);
  for (const timer of saveStateTimers.values()) clearTimeout(timer);
  saveStateTimers.clear();
  answerQueue.flushAll();
  memoQueue.flushAll();
});

watch(activeTab, () => {
  closeRulePopover();
  currentViewportItemId.value = null;
  navigationStatusItemId.value = null;
  if (navigationSettleFrame !== null) {
    window.cancelAnimationFrame(navigationSettleFrame);
    navigationSettleFrame = null;
  }
  outlineOpen.value = false;
  failedOpen.value = false;
  missingOpen.value = false;
  memoOpen.value = false;
  sessionStorage.setItem("inspectionScrollY", 0);
  window.scrollTo(0, 0);
  nextTick(scheduleCurrentViewportItemUpdate);
});

watch(visibleCategories, (cats) => {
  if (cats && cats.length > 0 && activeTab.value >= cats.length) activeTab.value = 0;
}, { immediate: true });

// SSE로 카테고리 결과 실시간 반영 (같은 팀의 변경사항)
watch(lastUpdate, (update) => {
  if (!update || update.year !== year || update.team_num !== num) return;
  if (update.deleted) {
    router.replace("/");
    return;
  }
  if (update.renumbered) return;
  setCategoryResult(update.category_id, update.result);
});

// SSE로 검차관 실시간 반영
watch(lastInspectorUpdate, (update) => {
  if (!update || update.year !== year || update.team_num !== num) return;
  if (update.deleted) {
    router.replace("/");
    return;
  }
  if (update.renumbered) return;
  const inspectors = Array.isArray(update.inspectors) ? update.inspectors : [];
  sheetData.value.inspectors[update.category_id] = inspectors;
  if (pendingUpdates) pendingUpdates.inspectors[update.category_id] = inspectors;
});

// 다른 브라우저의 변경은 로컬 저장 대기열보다 우선한다. 편집 중이면
// 로컬 값을 버리고 새로고침 안내를 표시해 오래된 값이 저장되지 않게 한다.
watch(lastAnswerUpdate, (update) => {
  if (!update || update.year !== year) return;
  if (update.renumbered && update.prevNum === num) {
    router.replace("/");
    return;
  }
  if (update.team_num !== num) return;
  if (update.deleted) {
    router.replace("/");
    return;
  }
  if (answerQueue.isOwnMutation(update.item_id, update.mutation_id)) return;
  if (focusedItemId.value === update.item_id || answerQueue.isDirty(update.item_id)) {
    answerQueue.rejectForRemote(update.item_id, update);
    return;
  }
  applyAnswer(update.item_id, update);
  answerQueue.acceptRemote(update.item_id, update.value);
});

// 메모도 답변과 같은 값 비교 규칙을 사용한다.
watch(lastMemoUpdate, (update) => {
  if (!update || update.year !== year || update.team_num !== num) return;
  if (update.deleted) {
    router.replace("/");
    return;
  }
  if (memoQueue.isOwnMutation(update.item_id, update.mutation_id)) return;
  if (editingMemo.value === update.item_id || memoQueue.isDirty(update.item_id)) {
    memoQueue.rejectForRemote(update.item_id, update);
    return;
  }
  applyMemo(update.item_id, update);
  memoQueue.acceptRemote(update.item_id, update.memo);
});

watch(lastEntriesUpdate, async (update) => {
  if (update?.year !== year) return;
  try {
    const [entries, vtList] = await Promise.all([
      fetchEntries(year),
      fetchVehicleTypes(year).catch(() => []),
    ]);
    if (!entries[num]) return router.replace("/");
    entry.value = entries[num];
    typeColorMap.value = Object.fromEntries(vtList.map(v => [v.name, v.color]));
  } catch (e) {
    error("팀 정보를 새로고침할 수 없습니다.");
  }
});

// 조회 시작 전부터 미확정이던 값만 기존 충돌 처리 대상으로 둔다.
watch(reconnected, async () => {
  if (!reconnected.value) return;
  const updates = { answers: {}, results: {}, inspectors: {} };
  pendingUpdates = updates;
  try {
    const data = await fetchSheetData(year, num);
    if (pendingUpdates !== updates) return;
    reconcileSaveQueuesAfterReconnect({
      answers: data.answers,
      updates: updates.answers,
      itemIds: templateItemsById.value.keys(),
      answerQueue,
      memoQueue,
    });
    Object.assign(data.results, updates.results);
    Object.assign(data.inspectors, updates.inspectors);
    sheetData.value = data;
  } catch {
    if (pendingUpdates === updates) error("데이터 동기화에 실패했습니다.");
  } finally {
    if (pendingUpdates === updates) pendingUpdates = null;
  }
});
</script>

<template>
  <div class="sheet-detail-page">
    <div class="top-actions">
      <button class="btn btn-ghost back-btn" @click="goBack">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18">
          <path d="m15 18-6-6 6-6" />
        </svg>
        돌아가기
      </button>
    </div>

    <div v-if="isReadOnly" class="readonly-banner">읽기 전용 모드</div>

    <div v-if="loading" class="loading"><div class="loading-spinner"></div></div>

    <template v-else>
      <!-- Team Header -->
      <div class="team-header card">
        <div class="card-body team-info">
          <span class="team-num">#{{ num }}</span>
          <span class="team-name">{{ entry?.univ }} {{ entry?.team }}</span>
          <!-- 유형 칩과 연도는 한 덩어리로 묶는다 — 팀명이 길어 줄이 넘어가도
               칩이 연도에서 떨어져 앞 줄에 남지 않게 한다. -->
          <span class="team-meta">
            <span
              v-if="entry?.type"
              class="badge team-type"
              :class="'badge-type-' + getTypeColor(entry.type)"
            >{{ entry.type }}</span>
            <span class="team-year">{{ year }}년</span>
          </span>
        </div>
      </div>

      <!-- Category Tabs -->
      <div class="tabs" ref="tabsRef" v-if="visibleCategories.length > 0">
        <button
          v-for="(cat, idx) in visibleCategories"
          :key="cat.id"
          class="tab"
          :class="{ active: activeTab === idx }"
          @click="activeTab = idx"
        >
          {{ catNumById[cat.id] }}. {{ cat.name }}
          <span
            v-if="getCategoryResult(cat.id)"
            class="tab-badge"
            :class="getCategoryResult(cat.id) === 'PASS' ? 'badge-success' : 'badge-danger'"
          >{{ getCategoryResult(cat.id) }}</span>
        </button>
      </div>

      <!-- Current category status and navigation -->
      <section
        v-if="inspectionStatusMap.total"
        class="inspection-progress"
        aria-label="검차 문항 현황과 빠른 이동"
      >
        <div class="inspection-overview-header">
          <div
            class="inspection-progress-label"
            role="progressbar"
            :aria-valuenow="inspectionStatusMap.completed"
            aria-valuemin="0"
            :aria-valuemax="inspectionStatusMap.total"
            :aria-label="`검차 진행률 ${inspectionStatusMap.completed}/${inspectionStatusMap.total}`"
          >
            <strong>진행률</strong>
            <span>{{ inspectionStatusMap.completed }}/{{ inspectionStatusMap.total }} · {{ inspectionStatusMap.percent }}%</span>
          </div>
          <div class="inspection-overview-actions">
            <button
              type="button"
              class="inspection-outline-toggle"
              :aria-expanded="outlineOpen"
              @click="outlineOpen = !outlineOpen"
            >소분류 목차</button>
            <button type="button" class="inspection-top-button" @click="scrollToTop">맨 위로</button>
          </div>
        </div>

        <div class="inspection-status-legend" role="group" aria-label="문항 상태 범례">
          <span v-for="entry in statusLegend" :key="entry.state" class="status-legend-item">
            <span class="status-swatch" :class="`status-${entry.state}`"></span>
            {{ entry.label }} {{ entry.count }}
          </span>
        </div>

        <div class="inspection-status-map" role="group" aria-label="문항 상태 맵">
          <template v-for="sub in inspectionStatusMap.subcategories" :key="sub.id">
            <div
              v-for="group in sub.groups"
              v-show="group.items.length"
              :key="group.id"
              class="status-map-group"
              role="group"
              :aria-label="`${sub.number}-${group.number} ${sub.name}, ${group.name}`"
            >
              <button
                v-for="item in group.items"
                :key="item.id"
                type="button"
                class="status-map-item"
                :class="[`status-${item.state}`, { 'is-current': highlightedStatusItemId === String(item.id) }]"
                :aria-current="currentViewportItemId === String(item.id) ? 'true' : undefined"
                :aria-label="statusItemLabel(sub, group, item)"
                :title="statusItemLabel(sub, group, item)"
                @click="scrollToItem(item.id)"
              ></button>
            </div>
          </template>
        </div>

        <div v-if="outlineOpen" class="inspection-outline" role="navigation" aria-label="소분류 목차">
          <div class="inspection-outline-heading">소분류와 그룹을 눌러 이동</div>
          <div class="inspection-outline-list">
            <div
              v-for="(sub, si) in currentCategory.subcategories"
              :key="sub.id"
              class="inspection-outline-subcategory"
            >
              <button type="button" class="outline-subcategory-link" @click="scrollToSub(sub.id)">
                <span>{{ subNum(si) }}</span>
                <strong>{{ sub.name }}</strong>
              </button>
              <div class="inspection-outline-groups">
                <button
                  v-for="(group, gi) in sub.groups"
                  :key="group.id"
                  type="button"
                  @click="scrollToGroup(group.id)"
                >{{ subNum(si) }}-{{ grpNum(gi) }} {{ group.name }}</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Failed items are shown as soon as an item is marked FAIL. -->
      <div v-if="failedItems.length" class="status-summary failed-summary">
        <button
          type="button"
          class="status-summary-toggle failed-summary-toggle"
          :aria-expanded="failedOpen"
          @click="failedOpen = !failedOpen"
        >
          FAIL 항목 {{ failedItems.length }}개
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" :class="{ 'chevron-open': failedOpen }">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <div v-if="failedOpen" class="status-summary-list failed-summary-list">
          <button
            v-for="item in failedItems"
            :key="item.id"
            type="button"
            class="status-summary-item failed-summary-item"
            @click="scrollToItem(item.id)"
          >
            <span class="memo-summary-path">{{ item.sub }} &rsaquo; {{ item.group }}</span>
            <span class="memo-summary-name"><span class="item-list-num">{{ item.num }}</span> {{ item.name }}</span>
          </button>
        </div>
      </div>

      <!-- Unanswered items are shown regardless of the category PASS/FAIL result. -->
      <div v-if="unansweredItems.length" class="status-summary missing-summary">
        <button
          type="button"
          class="status-summary-toggle missing-summary-toggle"
          :aria-expanded="missingOpen"
          @click="missingOpen = !missingOpen"
        >
          미입력 항목 {{ unansweredItems.length }}개
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" :class="{ 'chevron-open': missingOpen }">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <div v-if="missingOpen" class="status-summary-list missing-summary-list">
          <button
            v-for="item in unansweredItems"
            :key="item.id"
            type="button"
            class="status-summary-item missing-summary-item"
            @click="scrollToItem(item.id)"
          >
            <span class="memo-summary-path">{{ item.sub }} &rsaquo; {{ item.group }}</span>
            <span class="memo-summary-name"><span class="item-list-num">{{ item.num }}</span> {{ item.name }}</span>
          </button>
        </div>
      </div>

      <!-- Memos in the current category -->
      <div v-if="memoItems.length" class="memo-summary">
        <button class="memo-summary-toggle" @click="memoOpen = !memoOpen">
          메모 {{ memoItems.length }}개
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" :class="{ 'chevron-open': memoOpen }">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <Transition name="memo-summary-list">
          <div v-if="memoOpen" class="memo-summary-list">
            <button v-for="item in memoItems" :key="item.id" class="memo-summary-item" @click="scrollToMemoItem(item)">
              <span class="memo-summary-path">{{ item.path }}</span>
              <span class="memo-summary-name">{{ item.name }}</span>
              <span class="memo-summary-preview">{{ item.memo }}</span>
            </button>
          </div>
        </Transition>
      </div>

      <!-- Category Panel -->
      <div v-if="currentCategory" class="card category-panel">
        <div class="card-header panel-header">
          <div class="inspector-row">
            <span class="inspector-label">검차관</span>
            <div class="inspector-list" aria-live="polite">
              <span
                v-for="name in getInspectors(currentCategory.id)"
                :key="name"
                class="inspector-chip"
              >{{ name }}</span>
              <span v-if="!getInspectors(currentCategory.id).length" class="inspector-empty">
                응답 또는 메모를 편집하면 자동으로 추가됩니다.
              </span>
            </div>
          </div>
          <div class="result-toggle">
            <button
              class="btn btn-sm"
              :class="getCategoryResult(currentCategory.id) === 'PASS' ? 'btn-success' : 'btn-ghost'"
              :disabled="isReadOnly || (getCategoryResult(currentCategory.id) !== 'PASS' && !inspectionStatusMap.complete)"
              :title="inspectionStatusMap.complete || getCategoryResult(currentCategory.id) === 'PASS'
                ? '카테고리 PASS'
                : '진행률이 100%일 때 PASS할 수 있습니다.'"
              @click="onCategoryResultToggle(currentCategory.id, 'PASS')"
            >PASS</button>
            <button
              class="btn btn-sm"
              :class="getCategoryResult(currentCategory.id) === 'FAIL' ? 'btn-danger' : 'btn-ghost'"
              :disabled="isReadOnly"
              @click="onCategoryResultToggle(currentCategory.id, 'FAIL')"
            >FAIL</button>
          </div>
        </div>

        <div class="card-body panel-body">
          <div v-if="!currentCategory.subcategories?.length" class="empty-state">템플릿 항목이 없습니다.</div>

          <div v-for="(sub, si) in currentCategory.subcategories" :key="sub.id" :id="`sub-${sub.id}`" class="subcategory-section">
            <h4 class="subcategory-title">{{ subNum(si) }} - {{ sub.name }}<span v-if="sub.remarks" class="subcategory-remarks"> — {{ sub.remarks }}</span></h4>

            <div v-for="(grp, gi) in sub.groups" :key="grp.id" :id="`group-${grp.id}`" class="group-section">
              <h5 class="group-title">{{ grpNum(gi) }}. {{ grp.name }}<span v-if="grp.remarks" class="group-remarks"> — {{ grp.remarks }}</span></h5>

              <div v-for="(item, ii) in grp.items" :key="item.id" :id="`item-${item.id}`" :data-item-id="item.id" class="item-row">
                <span class="item-num-label">{{ itemNum(ii) }}</span>
                <div class="item-content">
                  <div class="item-heading">
                    <div class="item-info">
                      <div class="item-name-row">
                        <div class="item-name"><span v-html="renderMd(item.name)"></span></div>
                        <template v-if="item.rule_refs?.status === 'verified' && item.rule_refs.references.length">
                          <button
                            type="button"
                            class="rule-help-button"
                            aria-haspopup="dialog"
                            :aria-controls="rulePopoverId(item.id)"
                            :aria-expanded="openRulePopoverItemId === String(item.id)"
                            :aria-label="`${item.name} 대응 규정 보기`"
                            title="대응 규정 보기"
                            @click="onRulePopoverClick(item, $event)"
                          >
                            <span class="rule-help-emoji" aria-hidden="true">📖</span>
                            <span class="rule-help-label">규정</span>
                          </button>
                          <Teleport to="body">
                            <div
                              v-if="openRulePopoverItemId === String(item.id)"
                              :id="rulePopoverId(item.id)"
                              class="rule-help-popover"
                              role="dialog"
                              :aria-label="`${item.name} 대응 규정`"
                            >
                              <div v-if="rulePopoverState(item.id).loading" class="rule-help-message">규정 원문을 불러오는 중…</div>
                              <div v-else-if="rulePopoverState(item.id).error" class="rule-help-message rule-help-error">
                                {{ rulePopoverState(item.id).error }}
                              </div>
                              <template v-else>
                                <article
                                  v-for="rule in rulePopoverState(item.id).rules"
                                  :key="rule.rule_key"
                                  class="rule-help-clause"
                                >
                                  <div class="rule-help-clause-header">
                                    <strong>{{ ruleDocumentLabel(rule.document) }} {{ rule.citation }}</strong>
                                    <a
                                      class="rule-source-link"
                                      :href="sheetRuleLink(item.id, rule.referenceIndex)"
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      원문
                                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                                        <path d="M14 3h7v7" />
                                        <path d="M10 14 21 3" />
                                        <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
                                      </svg>
                                    </a>
                                  </div>
                                  <div
                                    class="rule-source-content"
                                    role="document"
                                    :aria-label="`${rule.citation} 규정 원문`"
                                    v-html="rule.contentHtml"
                                  ></div>
                                </article>
                              </template>
                            </div>
                          </Teleport>
                        </template>
                        <button
                          v-else-if="(item.rule_refs?.status || 'needs_review') === 'needs_review'"
                          type="button"
                          class="rule-help-button needs-review"
                          disabled
                          :aria-label="`${item.name} 규정 연결 검토 필요`"
                          title="규정 연결 검토 필요"
                        >검토 중</button>
                      </div>
                      <span v-if="item.remarks && item.answer_type !== 'checktable'" class="item-remarks">{{ item.remarks }}</span>
                    </div>
                  </div>
                  <div class="item-controls" :class="{ 'has-checktable': item.answer_type === 'checktable' }">
                  <!-- PASS/FAIL/N/A toggle -->
                  <div v-if="item.answer_type === 'passfail'" class="pf-toggle">
                    <button
                      class="btn btn-sm"
                      :class="getAnswer(item.id) === 'PASS' ? 'btn-success' : 'btn-ghost'"
                      :disabled="isReadOnly"
                      @click="onPassFailToggle(item.id, 'PASS')"
                    >P</button>
                    <button
                      class="btn btn-sm"
                      :class="getAnswer(item.id) === 'FAIL' ? 'btn-danger' : 'btn-ghost'"
                      :disabled="isReadOnly"
                      @click="onPassFailToggle(item.id, 'FAIL')"
                    >F</button>
                    <button
                      class="btn btn-sm"
                      :class="getAnswer(item.id) === 'N/A' ? 'btn-na' : 'btn-ghost'"
                      :disabled="isReadOnly"
                      @click="onPassFailToggle(item.id, 'N/A')"
                    >N/A</button>
                  </div>
                  <!-- Number input -->
                  <div v-else-if="item.answer_type === 'number' && item.calculation?.mode === 'computed'" class="calculated-control">
                    <span class="calculated-label">자동 계산값</span>
                    <span v-if="getCalculationText(item)" class="calculated-value">{{ getCalculationText(item) }}</span>
                    <span v-else class="calculated-hint">{{ getCalculationHint(item) }}</span>
                    <span v-if="getCalculationText(item) && item.unit" class="unit-label">{{ item.unit }}</span>
                  </div>
                  <div v-else-if="item.answer_type === 'number' && item.calculation?.mode === 'suggestion'" class="suggestion-control">
                    <div class="suggested-value">
                      <span class="suggested-label">규정</span>
                      <strong v-if="getCalculationText(item)">{{ getCalculationText(item) }}<span v-if="item.unit"> {{ item.unit }}</span></strong>
                      <span v-else class="calculated-hint">{{ getCalculationHint(item) }}</span>
                    </div>
                    <label class="input-with-unit measured-value">
                      <span class="measured-label">실측값</span>
                      <input
                        type="number"
                        class="form-input inline-input number-input"
                        :value="getAnswer(item.id)"
                        @focus="focusedItemId = item.id"
                        @blur="handleAnswerBlur()"
                        @input="onAnswerChange(item.id, $event.target.value)"
                        :disabled="isReadOnly"
                        placeholder="값"
                      />
                      <span v-if="item.unit" class="unit-label">{{ item.unit }}</span>
                    </label>
                  </div>
                  <div v-else-if="item.answer_type === 'number'" class="input-with-unit">
                    <input
                      type="number"
                      class="form-input inline-input number-input"
                      :value="getAnswer(item.id)"
                      @focus="focusedItemId = item.id"
                      @blur="handleAnswerBlur()"
                      @input="onAnswerChange(item.id, $event.target.value)"
                      :disabled="isReadOnly"
                      placeholder="값"
                    />
                    <span v-if="item.unit" class="unit-label">{{ item.unit }}</span>
                  </div>
                  <!-- Counter input -->
                  <div v-else-if="item.answer_type === 'counter'" class="input-with-unit counter-control">
                    <button
                      type="button"
                      class="btn btn-danger btn-sm counter-button"
                      :disabled="isReadOnly || Number(getAnswer(item.id) || 0) <= 0"
                      :aria-label="`${item.name} 감소`"
                      @click="onCounterChange(item.id, -1)"
                    >−</button>
                    <input
                      type="text"
                      inputmode="numeric"
                      pattern="[0-9]*"
                      class="form-input inline-input number-input counter-value"
                      :value="getAnswer(item.id)"
                      @focus="focusedItemId = item.id"
                      @blur="handleAnswerBlur()"
                      @input="onCounterInput(item.id, $event)"
                      :disabled="isReadOnly"
                      placeholder="0"
                      :aria-label="`${item.name} 현재 값`"
                    />
                    <button
                      type="button"
                      class="btn btn-success btn-sm counter-button"
                      :disabled="isReadOnly"
                      :aria-label="`${item.name} 증가`"
                      @click="onCounterChange(item.id, 1)"
                    >+</button>
                    <span v-if="item.unit" class="unit-label">{{ item.unit }}</span>
                  </div>
                  <!-- Text input -->
                  <div v-else-if="item.answer_type === 'text'" class="input-with-unit">
                    <input
                      type="text"
                      class="form-input inline-input text-input"
                      :value="getAnswer(item.id)"
                      @focus="focusedItemId = item.id"
                      @blur="handleAnswerBlur()"
                      @input="onAnswerChange(item.id, $event.target.value)"
                      :disabled="isReadOnly"
                      placeholder="입력"
                    />
                    <span v-if="item.unit" class="unit-label">{{ item.unit }}</span>
                  </div>
                  <!-- Checktable -->
                  <div v-else-if="item.answer_type === 'checktable'" class="checktable-block">
                    <div class="checktable-wrapper">
                      <table class="checktable">
                        <thead>
                          <tr>
                            <th></th>
                            <th v-for="col in getChecktableConfig(item).columns" :key="col">{{ col }}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr v-for="(row, ri) in getChecktableConfig(item).rows" :key="row">
                            <td class="checktable-row-header">{{ row }}</td>
                            <td v-for="(col, ci) in getChecktableConfig(item).columns" :key="col" class="checktable-cell">
                              <input
                                type="checkbox"
                                :checked="!!getChecktableValue(item.id)[`${ri}_${ci}`]"
                                @change="onChecktableToggle(item.id, ri, ci)"
                                :disabled="isReadOnly"
                              />
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                  <!-- Stopwatch: local convenience tool, no answer is saved. -->
                  <div v-else-if="item.answer_type === 'stopwatch'" class="stopwatch-control">
                    <span class="stopwatch-display">{{ formatStopwatchElapsed(getStopwatchElapsed(item.id)) }}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      :class="isStopwatchRunning(item.id) ? 'btn-danger' : 'btn-success'"
                      :disabled="isReadOnly"
                      @click="toggleStopwatch(item.id)"
                    >{{ isStopwatchRunning(item.id) ? "정지" : "시작" }}</button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      :disabled="isReadOnly || getStopwatchElapsed(item.id) === 0"
                      @click="resetStopwatch(item.id)"
                    >초기화</button>
                  </div>
                  <div
                    v-if="getAnswerUpdatedAt(item.id) || ['pending', 'saving', 'error', 'saved'].includes(answerSaveStates[item.id]?.state)"
                    class="edit-metadata answer-edit-metadata"
                    aria-live="polite"
                  >
                    <template v-if="getAnswerUpdatedAt(item.id)">
                      {{ getAnswerUpdatedBy(item.id) || "알 수 없음" }} ·
                      <time :datetime="getAnswerUpdatedAt(item.id)">{{ formatUpdatedAt(getAnswerUpdatedAt(item.id)) }}</time>
                    </template>
                    <span
                      v-if="answerSaveStates[item.id]?.state === 'pending' || answerSaveStates[item.id]?.state === 'saving'"
                      class="save-feedback"
                      :class="`save-${answerSaveStates[item.id].state}`"
                    >{{ getAnswerUpdatedAt(item.id) ? " · " : "" }}응답 저장 중…</span>
                    <span v-else-if="answerSaveStates[item.id]?.state === 'error'" class="save-feedback save-error">
                      <span>{{ getAnswerUpdatedAt(item.id) ? " · " : "" }}응답 저장 실패</span>
                      <button type="button" @click="retryAnswer(item.id)">재시도</button>
                    </span>
                    <span v-else-if="answerSaveStates[item.id]?.state === 'saved'" class="save-saved">{{ getAnswerUpdatedAt(item.id) ? " · " : "" }}응답 저장됨</span>
                  </div>
                  </div>

                  <!-- Memo: full content is visible below every answer control. -->
                  <div class="memo-area">
                    <div class="memo-editor">
                      <button
                        type="button"
                        class="memo-text"
                        :class="{
                          'memo-empty': !normalizeMemo(getMemo(item.id)),
                          'memo-readonly': isReadOnly,
                          'memo-editing': editingMemo === item.id,
                        }"
                        :disabled="isReadOnly"
                        @click="startEditMemo(item.id)"
                      >
                        <span class="memo-preview">{{ normalizeMemo(getMemo(item.id)) || "+ 메모 추가" }}</span>
                      </button>
                      <textarea
                        v-if="editingMemo === item.id"
                        class="form-input memo-input"
                        :value="getMemo(item.id)"
                        :data-memo-item="item.id"
                        rows="1"
                        @input="onMemoInput(item.id, $event)"
                        @blur="finishEditMemo(item.id)"
                        placeholder="메모 입력"
                      ></textarea>
                    </div>
                    <div
                      v-if="getMemoUpdatedAt(item.id) || ['pending', 'saving', 'error', 'saved'].includes(memoSaveStates[item.id]?.state)"
                      class="edit-metadata memo-edit-metadata"
                      aria-live="polite"
                    >
                      <template v-if="getMemoUpdatedAt(item.id)">
                        {{ getMemoUpdatedBy(item.id) || "알 수 없음" }} ·
                        <time :datetime="getMemoUpdatedAt(item.id)">{{ formatUpdatedAt(getMemoUpdatedAt(item.id)) }}</time>
                      </template>
                      <span
                        v-if="memoSaveStates[item.id]?.state === 'pending' || memoSaveStates[item.id]?.state === 'saving'"
                        class="save-feedback"
                        :class="`save-${memoSaveStates[item.id].state}`"
                      >{{ getMemoUpdatedAt(item.id) ? " · " : "" }}메모 저장 중…</span>
                      <span v-else-if="memoSaveStates[item.id]?.state === 'error'" class="save-feedback save-error">
                        <span>{{ getMemoUpdatedAt(item.id) ? " · " : "" }}메모 저장 실패</span>
                        <button type="button" @click="retryMemo(item.id)">재시도</button>
                      </span>
                      <span v-else-if="memoSaveStates[item.id]?.state === 'saved'" class="save-saved">{{ getMemoUpdatedAt(item.id) ? " · " : "" }}메모 저장됨</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="template.length > 0" class="empty-state-box">
        <p>{{ entry?.type }} 유형에 표시할 검차 카테고리가 없습니다.</p>
        <button class="btn btn-ghost" @click="router.push('/template')">템플릿 관리</button>
      </div>

      <div v-else class="empty-state-box">
        <p>이 연도에 대한 검차 시트 템플릿이 없습니다.</p>
        <button class="btn btn-ghost" @click="router.push('/template')">템플릿 관리</button>
      </div>
    </template>

  </div>
</template>

<style scoped>
.sheet-detail-page {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.top-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.readonly-banner {
  background: rgba(245, 158, 11, 0.15);
  color: var(--accent-warning);
  padding: 0.75rem 1rem;
  border-radius: 8px;
  font-weight: 600;
  font-size: 0.875rem;
  text-align: center;
}

.team-info {
  display: flex;
  align-items: center;
  gap: 1rem;
  flex-wrap: wrap;
}

.team-num {
  font-size: 1.5rem;
  font-weight: 800;
  font-family: "JetBrains Mono", monospace;
  color: var(--accent-primary);
}

.team-name {
  font-size: 1.125rem;
  font-weight: 600;
}

.team-meta {
  display: flex;
  align-items: center;
  gap: 1rem; /* .team-info의 gap과 맞춰 묶음 여부가 보이지 않게 한다 */
  flex-wrap: nowrap;
}

.team-type {
  flex-shrink: 0;
  white-space: nowrap;
}

.team-year {
  font-size: 0.875rem;
  color: var(--text-tertiary);
  white-space: nowrap;
}

/* Tabs */
.tabs {
  display: flex;
  gap: 0.25rem;
  padding: 0.25rem;
  border-radius: 10px;
  overflow-x: auto;
}

.tab {
  min-height: 44px;
  padding: 0.5rem 1rem;
  border-radius: 8px;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.2s ease;
  white-space: nowrap;
  border: none;
  background: none;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.tab:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.tab.active {
  color: var(--text-primary);
  background: var(--bg-tab-active, var(--bg-card));
  font-weight: 700;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.1);
}

.tab-badge {
  font-size: 0.625rem;
  font-weight: 700;
  padding: 0.125rem 0.375rem;
  border-radius: 4px;
}

.tab-badge.badge-success {
  background: rgba(16, 185, 129, 0.15);
  color: var(--accent-success);
}

.tab-badge.badge-danger {
  background: rgba(239, 68, 68, 0.15);
  color: var(--accent-danger);
}

/* Panel */
.panel-header {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.625rem;
}

.inspector-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.inspector-label {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}

.inspector-list {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  gap: 0.375rem;
  align-items: center;
  min-width: 0;
}

.inspector-chip {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0.25rem 0.5rem;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.12);
  color: var(--accent-primary);
  font-size: 0.75rem;
  font-weight: 600;
}

.inspector-empty {
  color: var(--text-tertiary);
  font-size: 0.75rem;
  line-height: 1.4;
}

.result-toggle {
  display: flex;
  gap: 0.5rem;
}

.result-toggle button {
  flex: 1;
  min-height: 44px;
}

.panel-body {
  padding: 1rem 1.25rem !important;
}

/* Subcategory & Group */
.subcategory-section {
  margin-bottom: 1.5rem;
}

.subcategory-section:last-child {
  margin-bottom: 0;
}

.subcategory-title {
  font-size: 1rem;
  font-weight: 700;
  color: var(--text-primary);
  margin-bottom: 0.75rem;
  padding-bottom: 0.375rem;
  border-bottom: 2px solid var(--accent-primary);
  word-break: keep-all;
  overflow-wrap: break-word;
}

.subcategory-remarks {
  font-weight: 400;
  font-size: 0.8125rem;
  color: var(--text-tertiary);
}

.group-section {
  margin-bottom: 1rem;
}

.group-title {
  font-size: 0.875rem;
  font-weight: 700;
  color: var(--text-primary);
  margin-bottom: 0.5rem;
  margin-top: 0.75rem;
  word-break: keep-all;
  overflow-wrap: break-word;
}

.group-remarks {
  font-weight: 400;
  font-size: 0.75rem;
  color: var(--text-tertiary);
}

/* Item row */
.item-row {
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  padding: 0.625rem 0 0.625rem 0.5rem;
}

.item-num-label {
  color: var(--text-tertiary);
  font-family: "JetBrains Mono", monospace;
  flex-shrink: 0;
  font-size: 0.875rem;
}

.item-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.5rem;
}

.item-heading {
  display: block;
  width: 100%;
  min-height: 1.5rem;
}

.item-info {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  min-width: 0;
  flex: 1;
}

.item-name {
  font-size: 0.875rem;
  font-weight: 500;
  word-break: keep-all;
  overflow-wrap: break-word;
}

.item-name-row {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
}

.item-name-row .item-name {
  flex: 1;
  min-width: 0;
}

.rule-help-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  gap: 0.25rem;
  height: 28px;
  padding: 0 0.55rem;
  border: 1px solid var(--border-color);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: 0.6875rem;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.rule-help-button:hover {
  border-color: var(--text-tertiary);
  background: var(--bg-hover);
  color: var(--text-primary);
}

.rule-help-emoji {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  font-size: 0.8125rem;
  line-height: 1;
  transform: translateY(-0.5px);
}

.rule-help-label {
  display: inline-flex;
  align-items: center;
  height: 14px;
  line-height: 14px;
}

.rule-help-button.needs-review {
  border-color: var(--accent-warning, #d97706);
  background: color-mix(in srgb, var(--accent-warning, #d97706) 12%, transparent);
  color: var(--accent-warning, #d97706);
  cursor: not-allowed;
  opacity: 0.85;
}

.rule-help-popover {
  position: absolute;
  z-index: 10;
  inset: auto;
  width: min(420px, calc(100vw - 1.5rem));
  max-height: min(480px, calc(100vh - 1.5rem));
  max-height: min(480px, calc(100dvh - 1.5rem));
  margin: 0;
  padding: 0;
  overflow-y: auto;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  background: var(--bg-card);
  color: var(--text-primary);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.35);
}

.rule-help-message {
  padding: 1rem;
  color: var(--text-tertiary);
  font-size: 0.8125rem;
}

.rule-help-error {
  color: var(--accent-danger);
}

.rule-help-clause {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.875rem 1rem;
}

.rule-help-clause + .rule-help-clause {
  border-top: 1px solid var(--border-color);
}

.rule-help-clause-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  gap: 0.75rem;
}

.rule-help-clause-header strong {
  color: var(--text-primary);
  font-size: 0.8125rem;
}

.rule-source-content {
  width: 100%;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  line-height: 1.6;
}

.rule-source-content :deep(h2) {
  margin: 0 0 0.625rem;
  color: var(--text-primary);
  font-size: 0.875rem;
}

.rule-source-content :deep(p) {
  margin: 0 0 0.625rem;
}

.rule-source-content :deep(ol),
.rule-source-content :deep(ul) {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin: 0.25rem 0 0.5rem;
  padding-left: 1.5rem;
}

.rule-source-content :deep(li > p:last-child) {
  margin-bottom: 0;
}

.rule-source-content :deep(li > ol),
.rule-source-content :deep(li > ul) {
  margin-top: 0.25rem;
}

.rule-source-content :deep(math[display="block"]),
.rule-source-content :deep(p > math:only-child) {
  display: block;
  max-width: 100%;
  margin: 0.75rem 0;
  overflow-x: auto;
  overflow-y: hidden;
}

.rule-source-content :deep(table) {
  width: 100%;
  margin: 0.625rem 0;
  border-collapse: collapse;
}

.rule-source-content :deep(td),
.rule-source-content :deep(th) {
  padding: 0.375rem;
  border: 1px solid var(--border-color);
  vertical-align: top;
}

.rule-source-link {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 0.25rem;
  color: var(--accent-primary);
  font-size: 0.75rem;
  font-weight: 700;
  text-decoration: none;
}

.rule-source-link:hover { text-decoration: underline; }
.rule-source-link svg { width: 13px; height: 13px; }

.item-name :deep(ul) {
  margin: 0.25rem 0;
  padding-left: 1.5em;
}

.item-name :deep(li) {
  margin: 0;
}

.item-remarks {
  font-size: 0.75rem;
  color: var(--text-tertiary);
}

.item-controls {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 0.5rem;
  row-gap: 0.25rem;
  width: 100%;
  margin-bottom: 0.25rem;
}

.item-controls.has-checktable {
  grid-template-columns: minmax(0, 1fr);
  gap: 0.25rem;
}

.item-controls.has-checktable .checktable-block {
  grid-column: 1;
}

.edit-metadata {
  color: var(--text-tertiary);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
}

.answer-edit-metadata {
  grid-column: 1 / -1;
  width: 100%;
  text-align: left;
}

.pf-toggle {
  display: flex;
  gap: 0.5rem;
}

.pf-toggle button {
  min-width: 44px;
  min-height: 44px;
}

.pf-toggle .btn-na {
  background: #64748b;
  color: white;
}

.pf-toggle .btn-na:hover:not(:disabled) {
  background: #475569;
}

.inline-input {
  width: auto;
  min-height: 44px;
  padding: 0.375rem 0.625rem;
  font-size: 0.875rem;
}

.number-input {
  width: 80px;
  text-align: right;
}

.text-input {
  width: 180px;
  max-width: 100%;
}

.input-with-unit {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.calculated-control,
.suggestion-control,
.suggested-value,
.measured-value {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  flex-wrap: wrap;
}

.calculated-control,
.suggestion-control {
  min-height: 44px;
}

.calculated-label,
.suggested-label,
.measured-label {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-tertiary);
}

.calculated-value,
.suggested-value strong {
  font-family: "JetBrains Mono", monospace;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.calculated-hint {
  font-size: 0.75rem;
  color: var(--text-tertiary);
}

.suggested-value {
  padding: 0.375rem 0.625rem;
  min-height: 36px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.measured-value {
  margin-left: 0.25rem;
}

.counter-control {
  flex-wrap: wrap;
}

.counter-button {
  width: 44px;
  min-width: 44px;
  height: 44px;
  padding-inline: 0;
  font-size: 1rem;
  line-height: 1;
}

.counter-value {
  width: 64px;
  height: 44px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.stopwatch-control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.375rem;
}

.stopwatch-control button {
  min-height: 44px;
}

.stopwatch-display {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 9rem;
  min-height: 44px;
  padding: 0.375rem 0.625rem;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-family: "JetBrains Mono", monospace;
  font-size: 1rem;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  line-height: 1.25;
  text-align: center;
}

.unit-label {
  font-size: 0.75rem;
  color: var(--text-tertiary);
  white-space: nowrap;
}

/* Checktable */
.checktable-block {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}

.checktable-wrapper {
  width: 100%;
  overflow-x: auto;
}

.checktable {
  border-collapse: collapse;
  font-size: 0.8125rem;
  width: auto;
}

.checktable th,
.checktable td {
  border: 1px solid var(--border-color);
  padding: 0.375rem 0.625rem;
  text-align: center;
  white-space: nowrap;
}

.checktable th {
  background: var(--bg-secondary);
  font-weight: 600;
  font-size: 0.75rem;
}

.checktable .checktable-row-header {
  font-weight: 600;
  text-align: left;
  background: var(--bg-secondary);
  font-size: 0.75rem;
}

.checktable .checktable-cell input {
  width: 18px;
  height: 18px;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

.checktable .checktable-cell input:disabled {
  cursor: default;
}

/* Memo: full-width display and editor share the same content-driven height. */
.memo-area {
  width: 100%;
  min-width: 0;
}

.memo-editor {
  position: relative;
  width: 100%;
  min-width: 0;
  min-height: 44px;
}

.memo-text {
  box-sizing: border-box;
  display: block;
  width: 100%;
  height: auto;
  min-height: 44px;
  min-width: 0;
  font-size: 0.875rem;
  line-height: 1.45;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0.375rem 0.625rem;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  text-align: left;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.memo-text:hover {
  background: var(--bg-hover);
}

.memo-empty {
  color: var(--text-tertiary);
  font-style: italic;
  border-style: dashed;
  background: transparent;
}

.memo-readonly {
  cursor: default;
}

.memo-editing {
  visibility: hidden;
}

.memo-input {
  position: absolute;
  inset: 0;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-height: 100%;
  resize: none;
  overflow-y: hidden;
  font-size: 0.875rem;
  line-height: 1.45;
  padding: 0.375rem 0.625rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.memo-preview {
  display: block;
  width: 100%;
  white-space: inherit;
}

.memo-edit-metadata {
  margin-top: 0.25rem;
  text-align: left;
}

.save-feedback {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  width: auto;
  font-size: 0.6875rem;
  color: var(--text-tertiary);
  white-space: nowrap;
  overflow: visible;
}

.save-feedback button {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--accent-primary);
  font: inherit;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
}

.save-error {
  color: var(--accent-danger);
}

.save-saved {
  color: var(--accent-success);
}

.inspection-progress {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.375rem 0.5rem;
  position: sticky;
  top: 0;
  z-index: 20;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-card);
  box-shadow: var(--shadow-card);
}

.inspection-overview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.375rem;
}

.inspection-progress-label {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
  white-space: nowrap;
}

.inspection-progress-label strong {
  color: var(--text-primary);
  font-size: 0.75rem;
}

.inspection-overview-actions {
  display: flex;
  gap: 0.25rem;
  flex-shrink: 0;
}

.inspection-outline-toggle,
.inspection-top-button {
  min-height: 32px;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
}

.inspection-outline-toggle:hover,
.inspection-top-button:hover,
.inspection-outline-toggle[aria-expanded="true"] {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.inspection-status-legend {
  display: flex;
  flex-wrap: nowrap;
  gap: 0.5rem;
  min-width: 0;
  overflow-x: auto;
  color: var(--text-secondary);
  font-size: 0.6875rem;
  scrollbar-width: none;
}

.inspection-status-legend::-webkit-scrollbar {
  display: none;
}

.status-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  white-space: nowrap;
}

.status-swatch {
  width: 10px;
  height: 10px;
  border: 1px solid transparent;
  border-radius: 3px;
}

.inspection-status-map {
  display: grid;
  grid-template-columns: repeat(auto-fill, 12.5px);
  grid-auto-rows: 12.5px;
  gap: 2px;
  min-width: 0;
  padding-block: 0.125rem;
}

.status-map-group {
  display: contents;
}

.status-map-item {
  width: 12.5px;
  height: 12.5px;
  min-height: 12.5px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 2px;
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}

.status-map-item:active,
.status-map-item.is-current {
  z-index: 1;
  transform: scale(1.25);
  box-shadow: var(--shadow-hover);
}

.inspection-status-map:has(.status-map-item:active) .status-map-item.is-current:not(:active) {
  z-index: auto;
  transform: none;
  box-shadow: none;
}

@media (hover: hover) and (pointer: fine) {
  .status-map-item:hover,
  .status-map-item:focus-visible {
    z-index: 1;
    transform: scale(1.25);
  }

  .inspection-status-map:has(.status-map-item:hover) .status-map-item.is-current:not(:hover),
  .inspection-status-map:has(.status-map-item:focus-visible) .status-map-item.is-current:not(:focus-visible) {
    z-index: auto;
    transform: none;
    box-shadow: none;
  }
}

.status-pass {
  background: var(--accent-success);
}

.status-fail {
  background: var(--accent-danger);
}

.status-na {
  background: #64748b;
}

.status-answered {
  background: var(--accent-primary);
}

.status-unanswered {
  border-color: var(--accent-warning);
  background: rgba(245, 158, 11, 0.12);
  color: var(--accent-warning);
}

.inspection-outline {
  max-height: 38vh;
  overflow-y: auto;
  padding-top: 0.5rem;
  border-top: 1px solid var(--border-color);
}

.inspection-outline-heading {
  margin-bottom: 0.5rem;
  color: var(--text-tertiary);
  font-size: 0.6875rem;
  font-weight: 600;
}

.inspection-outline-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.5rem;
}

.inspection-outline-subcategory {
  min-width: 0;
  padding: 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-secondary);
}

.outline-subcategory-link {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  min-height: 36px;
  padding: 0.25rem;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.outline-subcategory-link span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border-radius: 6px;
  background: rgba(59, 130, 246, 0.12);
  color: var(--accent-primary);
  font-family: "JetBrains Mono", monospace;
}

.outline-subcategory-link strong {
  min-width: 0;
  overflow: hidden;
  font-size: 0.8125rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inspection-outline-groups {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  padding: 0.25rem 0.25rem 0;
}

.inspection-outline-groups button {
  min-height: 36px;
  max-width: 100%;
  padding: 0.375rem 0.5rem;
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.75rem;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.inspection-outline-groups button:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* Team sheet memo index */
.memo-summary,
.status-summary {
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-card);
  overflow: hidden;
}

.failed-summary {
  border-color: rgba(239, 68, 68, 0.35);
  background: rgba(239, 68, 68, 0.08);
}

.missing-summary {
  border-color: rgba(245, 158, 11, 0.35);
  background: rgba(245, 158, 11, 0.08);
}

.memo-summary-toggle,
.status-summary-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 44px;
  padding: 0.625rem 1rem;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  font-weight: 600;
  cursor: pointer;
}

.failed-summary-toggle,
.missing-summary-toggle {
  min-height: 36px;
  padding: 0.375rem 0.75rem;
}

.failed-summary-toggle {
  color: var(--accent-danger);
}

.missing-summary-toggle {
  color: var(--accent-warning);
}

.memo-summary-toggle svg,
.status-summary-toggle svg {
  transition: transform 0.2s;
}

.memo-summary-toggle .chevron-open,
.status-summary-toggle .chevron-open {
  transform: rotate(180deg);
}

.memo-summary-list,
.status-summary-list {
  max-height: 320px;
  overflow-y: auto;
  border-top: 1px solid var(--border-color);
}

.failed-summary-list {
  border-top-color: rgba(239, 68, 68, 0.25);
}

.missing-summary-list {
  border-top-color: rgba(245, 158, 11, 0.25);
}

.memo-summary-item,
.status-summary-item {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  width: 100%;
  min-height: 44px;
  padding: 0.625rem 1rem;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.memo-summary-item + .memo-summary-item,
.status-summary-item + .status-summary-item {
  border-top: 1px solid var(--border-color);
}

.memo-summary-item:hover,
.status-summary-item:hover {
  background: var(--bg-hover);
}

.memo-summary-path {
  color: var(--text-tertiary);
  font-size: 0.6875rem;
}

.memo-summary-name {
  font-size: 0.8125rem;
  font-weight: 600;
}

.item-list-num {
  margin-right: 0.25rem;
  color: var(--text-tertiary);
  font-family: "JetBrains Mono", monospace;
}

.memo-summary-preview {
  max-width: 100%;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 0.75rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.memo-summary-list-enter-active,
.memo-summary-list-leave-active {
  transition: max-height 0.2s ease, opacity 0.2s ease;
  overflow: hidden;
}

.memo-summary-list-enter-from,
.memo-summary-list-leave-to {
  max-height: 0;
  opacity: 0;
}

.empty-state-box {
  text-align: center;
  padding: 3rem;
  color: var(--text-tertiary);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
}

</style>
