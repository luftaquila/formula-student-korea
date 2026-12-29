<script setup>
import { teamRows, teamLabel, teamMatches, compareTeamRows } from "@shared/browser/team-table.js";
import TeamSummary from "@shared/browser/TeamSummary.vue";
import { isGridArrow, focusAdjacentInput } from "@shared/browser/input-grid.js";
import { categoryAppliesTo } from "@shared/common/inspection-category.js";
import { ref, onMounted, onUnmounted, computed, watch } from "vue";
import { fetchEndurance, fetchEntryYears, fetchScore, fetchScorePublication, fetchVehicleTypes, updateManualScore, updatePenalty, updateScorePublication, updateSetting } from "../api";
import { useNotification } from "@shared/browser/useNotification.js";
import { useTableHeadBand } from "@shared/browser/useTableHeadBand.js";
import { usePersistentTypeFilters } from "@shared/browser/usePersistentTypeFilters.js";
import { useScoreYear } from "../composables/useScoreYear.js";
import { useScoreDraft } from "../composables/useScoreDraft.js";
import { useScoreSnapshot, useTypeColors } from "../composables/useScoreSnapshot.js";
import { usePublication } from "../composables/usePublication.js";
import { currentCompetitionYear } from "@shared/common/competition-year.mjs";
import { formatScoreResult as formatResult } from "../lib/scoreExport.js";
import { buildOfficialScoreWorkbookModel, downloadOfficialScoreWorkbook } from "../lib/officialScoreWorkbook.js";
import { bestRunIndex, finishedRun } from "../../../lib/event-results.mjs";
import { energyPoints, scoreTotals } from "../../../lib/score-totals.mjs";
import { calculateAdjustedResult } from "../../../lib/adjusted-result.mjs";
import { useSSE } from "../composables/useSSE";
import { permissionComputed } from "@shared/browser/officialsStore.js";

const { error, success } = useNotification();
const canManage = permissionComputed("score.manage");
const { lastEntryUpdate, lastInspectionUpdate, lastAnswerUpdate, lastTrafficRecordUpdate, lastManualScoreUpdate, lastPenaltyUpdate, lastSettingUpdate, lastEnduranceUpdate, lastPublicationUpdate, reconnected } = useSSE();

const selectedYear = ref(currentCompetitionYear());
const exportingXlsx = ref(false);
const publication = usePublication(selectedYear, {
  read: fetchScorePublication, write: updateScorePublication, error, success,
});
const { loading: publicationLoading, enabled: publicEnabled, toggle: handlePublicationToggle } = publication;
const searchQuery = ref("");
const showInspection = ref(localStorage.getItem("score-show-inspection") !== "false");
watch(showInspection, (v) => localStorage.setItem("score-show-inspection", v));
const expandedRows = ref(new Set());
const detailExpandedTeam = ref(null);
const detailSortMode = ref("time");
const hoveredEvtGroup = ref(null);
const displayMode = ref(localStorage.getItem("score-display-mode") || "record");
watch(displayMode, (v) => localStorage.setItem("score-display-mode", v));

const tableRef = ref(null);
const headScrollerRef = ref(null);
const headBandRef = ref(null);
useTableHeadBand({ tableRef, scrollerRef: headScrollerRef, bandRef: headBandRef });

// 정렬 상태
const sortKey = ref(null);
const sortOrder = ref("asc");

const snapshot = useScoreSnapshot(selectedYear, fetchScore, error);
const { entries, inspection, events, manualScores, penalties, settings, energy } = snapshot;
const palette = useTypeColors(selectedYear, fetchVehicleTypes);
const typeColorMap = palette.colors;

const dynamicEvents = computed(() => events.value.filter((e) => e.type !== "내구"));
const enduranceEvent = computed(() => events.value.find((e) => e.type === "내구") || { type: "내구", records: {} });

const vehicleTypes = computed(() => {
  const types = new Set();
  for (const e of Object.values(entries.value)) {
    if (e.type) types.add(e.type);
  }
  return [...types].sort();
});
const typeFilters = usePersistentTypeFilters("score-board-type-filter", vehicleTypes);

const editingSettingCell = ref(null); // "penalty:cone_penalty:가속" or "setting:total:내구"

const isReadOnly = computed(() => selectedYear.value !== currentCompetitionYear());
const publicPageUrl = computed(() => `${import.meta.env.BASE_URL}public/${selectedYear.value}`);

const entryList = computed(() => {
  let list = teamRows(entries.value);
  // 차량 유형 필터
  if (vehicleTypes.value.length > 0) {
    list = list.filter(e => !e.type || typeFilters.value[e.type] !== false);
  }
  if (searchQuery.value) {
    list = list.filter(teamMatches(searchQuery.value));
  }

  if (!sortKey.value) return list.sort((a, b) => a.num - b.num);

  return [...list].sort((a, b) => {
    let aVal, bVal;

    if (["num", "team", "type"].includes(sortKey.value)) {
      return compareTeamRows(a, b, sortKey.value, sortOrder.value);
    }
    if (sortKey.value === "cornerWeight") {
      aVal = getCurbWeight(a.num);
      bVal = getCurbWeight(b.num);
      aVal = aVal != null ? Number(aVal) : Infinity;
      bVal = bVal != null ? Number(bVal) : Infinity;
    } else if (sortKey.value === "totalScore") {
      aVal = getTotalScore(a.num);
      bVal = getTotalScore(b.num);
      return sortOrder.value === "asc" ? bVal - aVal : aVal - bVal;
    } else if (["report", "energy", "bonus", "deduction"].includes(sortKey.value)) {
      aVal = sortKey.value === "energy" ? (getEnergyScore(a.num) ?? Infinity) : (manualScores.value[a.num]?.[sortKey.value] ?? Infinity);
      bVal = sortKey.value === "energy" ? (getEnergyScore(b.num) ?? Infinity) : (manualScores.value[b.num]?.[sortKey.value] ?? Infinity);
    } else if (sortKey.value.startsWith("event:")) {
      const eventType = sortKey.value.slice(6);
      const evt = events.value.find(e => e.type === eventType);
      if (displayMode.value === "score") {
        aVal = getEventScore(eventType, a.num) ?? -Infinity;
        bVal = getEventScore(eventType, b.num) ?? -Infinity;
        // 점수 높은 순이 기본
        return sortOrder.value === "asc" ? bVal - aVal : aVal - bVal;
      }
      const aRec = evt?.records[a.num];
      const bRec = evt?.records[b.num];
      const aAdj = getAdjustedResult(eventType, aRec);
      const bAdj = getAdjustedResult(eventType, bRec);
      const sortValue = (rec, adjusted) => {
        if (adjusted != null) return Number(adjusted);
        if (rec?.status === "DNF" || rec?.status === "DSQ") return Number.MAX_SAFE_INTEGER;
        return Infinity;
      };
      aVal = sortValue(aRec, aAdj);
      bVal = sortValue(bRec, bAdj);
    } else {
      aVal = 0;
      bVal = 0;
    }

    if (aVal < bVal) return sortOrder.value === "asc" ? -1 : 1;
    if (aVal > bVal) return sortOrder.value === "asc" ? 1 : -1;
    return 0;
  });
});

const { availableYears, loading, initialize, onYearChange, dispose } = useScoreYear(selectedYear, {
  fetchEntryYears, reset: resetYear, load: reload, error,
});
onMounted(initialize);
onUnmounted(dispose);

function resetYear() {
  snapshot.reset();
  palette.reset();
  publication.reset();
  detailExpandedTeam.value = null;
  expandedRows.value.clear();
  sortKey.value = null;
  sortOrder.value = "asc";
}

onMounted(() => document.addEventListener("click", handleOutsideClick));
onUnmounted(() => document.removeEventListener("click", handleOutsideClick));

function handleOutsideClick(e) {
  if (expandedRows.value.size && !e.target.closest(".col-corner-weight")) {
    expandedRows.value.clear();
  }
}

function reload() {
  return Promise.all([snapshot.load(), palette.load({ force: true }), publication.load()]);
}

// 검차 결과
function getInspectionResult(num, catId) {
  return inspection.value.teams[num]?.results?.[catId] || "";
}

// 경기 기록
function getTeamEvent(evt, num) {
  return evt.records[num] || null;
}

// 페널티 반영 기록 (ms)
function getAdjustedResult(eventType, rec) {
  const pen = penalties.value[eventType] || {};
  return calculateAdjustedResult(eventType, rec, pen);
}

// 사전 계산된 점수 캐시 (events/penalties/settings 변경 시 자동 재계산)
const scoreCache = computed(() => scoreTotals({
  entries: entries.value,
  events: events.value,
  penalties: penalties.value,
  settings: settings.value,
  manualScores: manualScores.value,
  energy: energy.value,
}));

// 점수 계산 (캐시에서 O(1) 조회)
function getEventScore(eventType, num) {
  return scoreCache.value.eventScoreMap[eventType]?.[num] ?? null;
}

// 총점 계산 (캐시에서 O(1) 조회)
function getTotalScore(num) {
  return scoreCache.value.totalScoreMap[num] ?? 0;
}

function getEnergyResult(num) {
  return energy.value.teams?.[num] || null;
}

function getEnergyScore(num) {
  return energyPoints(getEnergyResult(num));
}

function getEnergyTitle(num) {
  const result = getEnergyResult(num);
  if (!result) return "에너지 계측값을 입력하세요.";
  if (result.reason) return result.reason;
  const details = [];
  if (result.co2Per100Km != null) details.push(`${result.co2Per100Km} kg CO₂/100 km`);
  if (result.ef != null) details.push(`EF ${result.ef}`);
  return details.join(" · ") || "에너지 효율 점수";
}

function getTypeColor(type) {
  if (!type) return "blue";
  return typeColorMap.value[type] || "blue";
}

function formatTime(time) {
  return new Date(time).toLocaleString("ko-KR");
}

const manualDraft = useScoreDraft(entryList);
const {
  display: manualDisplayValue, focus: handleManualFocus, input: handleManualInput,
} = manualDraft;

async function handleManualBlur(teamNum, scoreType, event) {
  if (!manualDraft.editing(teamNum, scoreType)) return;
  const { teamId } = manualDraft.cell.value;
  const value = event.target.value;
  manualDraft.clear();
  const numValue = value === "" ? null : Number(value);
  const oldValue = manualScores.value[teamNum]?.[scoreType] ?? null;
  if (numValue === oldValue) return;

  if (!manualScores.value[teamNum]) manualScores.value[teamNum] = {};
  const edited = manualScores.value[teamNum];
  edited[scoreType] = numValue;

  try {
    await updateManualScore(selectedYear.value, teamNum, scoreType, numValue, teamId);
  } catch {
    if (manualScores.value[teamNum] === edited && edited[scoreType] === numValue) edited[scoreType] = oldValue;
    error("점수 저장에 실패했습니다.");
  }
}

function getManualScore(teamNum, scoreType) {
  return manualScores.value[teamNum]?.[scoreType] ?? null;
}

function isReportOverMax(teamNum) {
  const value = getManualScore(teamNum, "report");
  const maximum = getSetting("보고서", "total");
  return value != null && maximum != null && value > maximum;
}

// 페널티 설정 저장
async function handlePenaltySave(eventType, field, value) {
  editingSettingCell.value = null;
  editingSettingValue.value = null;
  const numValue = value === "" ? 0 : Number(value);
  if (isNaN(numValue) || numValue < 0) return;

  const current = penalties.value[eventType] || { cone_penalty: 0, oc_penalty: 0, start_delay: 0 };
  const oldValue = current[field] ?? 0;
  if (numValue === oldValue) return;

  if (!penalties.value[eventType]) penalties.value[eventType] = { cone_penalty: 0, oc_penalty: 0, start_delay: 0 };
  const edited = penalties.value[eventType];
  edited[field] = numValue;

  try {
    const p = penalties.value[eventType];
    await updatePenalty(selectedYear.value, eventType, p.cone_penalty, p.oc_penalty, p.start_delay);
  } catch {
    if (penalties.value[eventType] === edited && edited[field] === numValue) edited[field] = oldValue;
    error("페널티 설정 저장에 실패했습니다.");
  }
}

function getPenalty(eventType, field) {
  return penalties.value[eventType]?.[field] ?? 0;
}

// 설정 칸도 수동 점수 칸과 같은 이유로 편집 버퍼가 필요하다. SSE(페널티·설정·교통 기록)나
// 1초 단위 리렌더링이 들어오면 Vue가 `value`를 스토어 값으로 되돌리고, blur가 되돌아간 값을
// 읽어 `numValue === oldValue`로 판단해 저장 요청이 나가지 않는다.
const editingSettingValue = ref(null);

function settingDisplayValue(key, stored) {
  return editingSettingCell.value === key && editingSettingValue.value !== null
    ? editingSettingValue.value
    : stored;
}

function handleSettingInput(key, event) {
  if (editingSettingCell.value === key) editingSettingValue.value = event.target.value;
}

function startSettingEdit(key, stored) {
  if (isReadOnly.value) return;
  // 이 핸들러는 <td>에 걸려 있고 열린 <input>이 그 안에 있다. 편집 중에 입력칸을 다시
  // 클릭하면(캐럿 이동) 클릭이 <td>로 버블링되므로, 여기서 무조건 버퍼를 다시 심으면
  // 타이핑하던 값이 저장된 값으로 되돌아간다. 이미 편집 중인 칸이면 아무것도 하지 않는다.
  if (editingSettingCell.value === key) return;
  editingSettingCell.value = key;
  editingSettingValue.value = stored == null ? "" : String(stored);
}

function settingInputRef(el) {
  if (el) { el.focus(); el.select(); }
}

// 점수 설정 저장
async function handleSettingSave(eventType, key, value) {
  editingSettingCell.value = null;
  editingSettingValue.value = null;
  const numValue = value === "" ? null : Number(value);
  if (numValue !== null && isNaN(numValue)) return;

  const oldValue = settings.value[eventType]?.[key] ?? null;
  if (numValue === oldValue) return;

  if (!settings.value[eventType]) settings.value[eventType] = {};
  const edited = settings.value[eventType];
  edited[key] = numValue;

  try {
    await updateSetting(selectedYear.value, eventType, key, numValue);
  } catch {
    if (settings.value[eventType] === edited && edited[key] === numValue) edited[key] = oldValue;
    error("점수 설정 저장에 실패했습니다.");
  }
}

function getSetting(eventType, key) {
  return settings.value[eventType]?.[key] ?? null;
}

// 키보드 방향키 네비게이션 (내구 입력과 동일)
function handleKeyNav(e) {
  if (!isGridArrow(e.key)) return;
  const target = e.target;
  if (target.tagName !== "INPUT" || target.disabled) return;
  e.preventDefault();

  const rows = e.currentTarget.querySelectorAll("tbody tr.team-row");
  focusAdjacentInput(rows, target, e.key, "input:not([disabled])");
}

// 정렬
function handleSort(key) {
  if (sortKey.value === key) {
    sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  } else {
    sortKey.value = key;
    sortOrder.value = "asc";
  }
}

function getSortIcon(key) {
  if (sortKey.value !== key) return "↕";
  return sortOrder.value === "asc" ? "↑" : "↓";
}

// SSE로 검차 결과 실시간 반영
watch(lastInspectionUpdate, (update) => {
  if (!update || update.year !== selectedYear.value) return;
  const { team_num, category_id, result } = update;
  snapshot.patch(() => {
    inspection.value.teams[team_num] ??= { inspectors: {}, results: {} };
    inspection.value.teams[team_num].results[category_id] = result;
  });
});

// SSE로 검차 답변(코너웨이트) 실시간 반영
watch(lastAnswerUpdate, (update) => {
  if (!update || update.year !== selectedYear.value) return;
  const { team_num, item_id, value } = update;
  snapshot.patch(() => {
    const cw = inspection.value.cornerWeight;
    if (!cw) return;
    const keyMap = { [cw.items.curb]: "curb", [cw.items.fl]: "fl", [cw.items.fr]: "fr", [cw.items.rl]: "rl", [cw.items.rr]: "rr" };
    const key = keyMap[item_id];
    if (key) {
      if (!cw.teams[team_num]) cw.teams[team_num] = {};
      cw.teams[team_num][key] = value;
    }
  });
});

// SSE로 수동 점수 실시간 반영
watch(lastManualScoreUpdate, (update) => {
  if (!update || update.year !== selectedYear.value) return;
  const { team_num, score_type, value } = update;
  snapshot.patch(() => {
    manualScores.value[team_num] ??= {};
    manualScores.value[team_num][score_type] = value;
  });
});

watch(lastPenaltyUpdate, snapshot.acceptPenalty);
watch(lastSettingUpdate, snapshot.acceptSetting);

function refreshRecords(update) {
  if (update.year == null || update.year === selectedYear.value) snapshot.refresh();
}
watch(lastTrafficRecordUpdate, refreshRecords);
watch(lastEnduranceUpdate, refreshRecords);

watch(lastEntryUpdate, update => {
  if (update?.year !== selectedYear.value) return;
  snapshot.refresh();
  palette.load({ force: true });
});

watch(lastPublicationUpdate, publication.accept, { flush: "sync" });
watch(reconnected, reload);

// 카테고리 오버라이드 판별
function isOverriddenCategory(catId) {
  return catId === inspection.value.cornerWeight?.categoryId;
}

function getOverrideKey(catId) {
  if (catId === inspection.value.cornerWeight?.categoryId) return "cornerWeight";
  return null;
}

// 코너웨이트 헬퍼
function getCurbWeight(num) {
  return inspection.value.cornerWeight?.teams[num]?.curb ?? null;
}

function getCornerWeight(num) {
  return inspection.value.cornerWeight?.teams[num] ?? null;
}

function getFRRatio(num) {
  const cw = getCornerWeight(num);
  if (!cw) return null;
  const fl = Number(cw.fl), fr = Number(cw.fr), rl = Number(cw.rl), rr = Number(cw.rr);
  if (!fl || !fr || !rl || !rr) return null;
  const total = fl + fr + rl + rr;
  const front = ((fl + fr) / total * 100).toFixed(1);
  const rear = ((rl + rr) / total * 100).toFixed(1);
  return { front, rear };
}

function getLRRatio(num) {
  const cw = getCornerWeight(num);
  if (!cw) return null;
  const fl = Number(cw.fl), fr = Number(cw.fr), rl = Number(cw.rl), rr = Number(cw.rr);
  if (!fl || !fr || !rl || !rr) return null;
  const total = fl + fr + rl + rr;
  const left = ((fl + rl) / total * 100).toFixed(1);
  const right = ((fr + rr) / total * 100).toFixed(1);
  return { left, right };
}

// 세부 기록 확장 행
const allEvents = computed(() => [...dynamicEvents.value, enduranceEvent.value]);

const totalColumns = computed(() => {
  let cols = 3; // num, team, type
  if (showInspection.value) cols += inspection.value.categories.length;
  cols += 1; // total
  cols += dynamicEvents.value.length; // dynamic events
  cols += 1; // endurance
  cols += 4; // report, calculated energy, bonus, deduction
  return cols;
});

function handleRowClick(num, event) {
  if (event.target.closest(".col-corner-weight, .manual-input, .setting-cell, input, button, a")) return;
  detailExpandedTeam.value = detailExpandedTeam.value === num ? null : num;
}

function getAllRuns(eventType, num) {
  const evt = events.value.find((e) => e.type === eventType);
  return evt?.records[num]?.allRuns || [];
}

function getRunAdjusted(eventType, run) {
  const pen = penalties.value[eventType] || {};
  return calculateAdjustedResult(eventType, run, pen);
}

function getBestRunIndex(eventType, num) {
  return bestRunIndex(eventType, getAllRuns(eventType, num), penalties.value[eventType]);
}

function getSortedRuns(eventType, num) {
  const runs = getAllRuns(eventType, num);
  const indexed = runs.map((r, i) => ({ ...r, origIndex: i }));
  if (detailSortMode.value === "score") {
    const pen = penalties.value[eventType] || { cone_penalty: 0, oc_penalty: 0 };
    indexed.sort((a, b) => {
      const aAdj = finishedRun(a) ? calculateAdjustedResult(eventType, a, pen) : Infinity;
      const bAdj = finishedRun(b) ? calculateAdjustedResult(eventType, b, pen) : Infinity;
      if (aAdj === bAdj) return String(a.status || "").localeCompare(String(b.status || ""));
      return aAdj - bAdj;
    });
  }
  return indexed;
}

function hasAnyRuns(num) {
  return allEvents.value.some((evt) => getAllRuns(evt.type, num).length > 0);
}

function toggleCornerWeight(num) {
  if (expandedRows.value.has(num)) {
    expandedRows.value.delete(num);
  } else {
    expandedRows.value.add(num);
  }
}

async function exportXlsx() {
  if (exportingXlsx.value) return;
  exportingXlsx.value = true;
  try {
    const endurance = await fetchEndurance(selectedYear.value);
    const model = buildOfficialScoreWorkbookModel({
      score: {
        year: selectedYear.value,
        entries: entries.value,
        inspection: inspection.value,
        events: events.value,
        manualScores: manualScores.value,
        penalties: penalties.value,
        settings: settings.value,
        energy: energy.value,
      },
      endurance,
      scoreCache: scoreCache.value,
    });
    await downloadOfficialScoreWorkbook(model);
  } catch {
    error("성적표 XLSX를 생성할 수 없습니다.");
  } finally {
    exportingXlsx.value = false;
  }
}
</script>

<template>
  <div class="score-page">
    <div class="top-row">
      <div class="filter-bar">
        <div class="filter-group">
          <label class="filter-label">엔트리</label>
          <select class="filter-input" v-model.number="selectedYear" @change="onYearChange">
            <option v-for="y in availableYears" :key="y" :value="y">{{ y }}년</option>
          </select>
        </div>
        <div class="filter-group">
          <label class="filter-label">검색</label>
          <input class="filter-input" v-model="searchQuery" placeholder="엔트리 / 학교 / 팀명" />
        </div>
        <div class="filter-group type-filter-gap">
          <label class="filter-label">필터</label>
          <label class="filter-checkbox">
            <input type="checkbox" v-model="showInspection" />
            <span>검차</span>
          </label>
        </div>
        <div class="filter-group type-filter-gap" v-if="vehicleTypes.length">
          <label class="filter-label">유형</label>
          <div class="type-filter-group" data-testid="score-team-type-filter">
            <label v-for="t in vehicleTypes" :key="t" class="filter-checkbox">
              <input type="checkbox" v-model="typeFilters[t]" />
              <span class="badge" :class="'badge-type-' + getTypeColor(t)">{{ t }}</span>
            </label>
          </div>
        </div>
        <div class="filter-group type-filter-gap">
          <label class="filter-label">표시</label>
          <div class="mode-toggle">
            <button class="mode-btn" :class="{ active: displayMode === 'record' }" @click="displayMode = 'record'">기록</button>
            <button class="mode-btn" :class="{ active: displayMode === 'score' }" @click="displayMode = 'score'">점수</button>
          </div>
        </div>
        <div class="filter-group action-group">
          <label class="filter-label">&nbsp;</label>
          <div class="action-buttons">
            <button class="action-link" :disabled="exportingXlsx" @click="exportXlsx"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="action-icon"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></svg>{{ exportingXlsx ? "생성 중" : "XLSX" }}</button>
            <router-link to="/endurance" class="action-link nav-link">내구 입력</router-link>
          </div>
        </div>
      </div>
    </div>

    <div v-if="isReadOnly" class="readonly-banner">읽기 전용 모드 (과거 연도)</div>

    <!-- 메인 테이블 -->
    <div class="card table-card team-table-card">
      <div class="card-header score-card-header">
        <div class="header-left">
          <h3>성적표</h3>
          <span class="count-badge">{{ entryList.length }}개 팀</span>
        </div>
        <div class="publication-actions">
          <button
            v-if="publicEnabled == null"
            class="btn btn-ghost btn-sm"
            type="button"
            :disabled="publicationLoading"
            @click="publication.load()"
          >{{ publicationLoading ? "공개 상태 확인 중" : "공개 상태 미확인 · 다시 확인" }}</button>
          <label v-else-if="canManage" class="publication-toggle">
            <span>공개</span>
            <span class="toggle-switch">
              <input
                type="checkbox"
                :checked="publicEnabled"
                :disabled="publicationLoading"
                role="switch"
                :aria-checked="publicEnabled"
                @change="handlePublicationToggle($event.target.checked)"
              />
              <span class="toggle-slider"></span>
            </span>
          </label>
          <a
            v-if="publicEnabled"
            :href="publicPageUrl"
            class="btn btn-ghost btn-sm public-link"
            target="_blank"
            rel="noopener noreferrer"
            title="공개 페이지 열기"
          >공개</a>
          <button v-else-if="publicEnabled === false" type="button" class="btn btn-ghost btn-sm public-link" disabled>공개</button>
        </div>
      </div>
      <div class="card-body table-body team-table-body">
        <div v-if="loading" class="loading"><div class="loading-spinner"></div></div>
        <div v-else class="sticky-host team-table-sticky-host">
          <div ref="headBandRef" class="head-band team-table-head-band" data-testid="score-team-sticky-header"></div>
          <div ref="headScrollerRef" class="table-container team-table-scroll" data-testid="score-team-table-scroll">
          <table ref="tableRef" class="data-table score-table team-table" @keydown="handleKeyNav">
            <thead>
              <tr>
                <th class="col-num sortable" @click="handleSort('num')">엔트리 <span class="sort-icon">{{ getSortIcon('num') }}</span></th>
                <th class="col-team sortable" @click="handleSort('team')">학교 / 팀 <span class="sort-icon">{{ getSortIcon('team') }}</span></th>
                <th class="col-type sortable" @click="handleSort('type')">유형 <span class="sort-icon">{{ getSortIcon('type') }}</span></th>
                <th
                  v-for="cat in inspection.categories"
                  :key="'h-insp-'+cat.id"
                  class="col-inspection"
                  :class="{ sortable: isOverriddenCategory(cat.id) }"
                  v-show="showInspection"
                  @click="isOverriddenCategory(cat.id) && handleSort(getOverrideKey(cat.id))"
                >{{ cat.name }} <span v-if="isOverriddenCategory(cat.id)" class="sort-icon">{{ getSortIcon(getOverrideKey(cat.id)) }}</span></th>
                <th class="col-total sortable" @click="handleSort('totalScore')">총점 <span class="sort-icon">{{ getSortIcon('totalScore') }}</span></th>
                <th
                  v-for="evt in dynamicEvents"
                  :key="'h-evt-'+evt.type"
                  class="col-event sortable"
                  @click="handleSort('event:' + evt.type)"
                >{{ evt.type }} <span class="sort-icon">{{ getSortIcon('event:' + evt.type) }}</span></th>
                <th class="col-event sortable" @click="handleSort('event:내구')">내구 <span class="sort-icon">{{ getSortIcon('event:내구') }}</span></th>
                <th class="col-manual sortable" @click="handleSort('report')">보고서 <span class="sort-icon">{{ getSortIcon('report') }}</span></th>
                <th class="col-manual sortable" @click="handleSort('energy')">에너지 <span class="sort-icon">{{ getSortIcon('energy') }}</span></th>
                <th class="col-manual sortable" @click="handleSort('bonus')">가점 <span class="sort-icon">{{ getSortIcon('bonus') }}</span></th>
                <th class="col-manual sortable" @click="handleSort('deduction')">감점 <span class="sort-icon">{{ getSortIcon('deduction') }}</span></th>
              </tr>
            </thead>
            <tbody>
              <template v-for="entry in entryList" :key="`${entry.id}/${entry.num}`">
              <tr class="team-row" :class="{ 'expanded-row': detailExpandedTeam === entry.num }" @click="handleRowClick(entry.num, $event)">
                  <td class="col-num">
                    <TeamSummary :number="entry.num" :entry="entry" :color="getTypeColor(entry?.type)" />
                  </td>
                  <td class="col-team"><span class="entry-name">{{ teamLabel(entry) }}</span></td>
                  <td class="col-type"><span class="badge" :class="'badge-type-' + getTypeColor(entry.type)" v-if="entry.type">{{ entry.type }}</span></td>
                  <template v-for="cat in inspection.categories" :key="'insp-'+cat.id+'-'+entry.num">
                    <!-- 이 차량 유형에 표시하지 않는 카테고리 → 빈 칸 -->
                    <td
                      v-if="!categoryAppliesTo(cat, entry.type)"
                      v-show="showInspection"
                      class="col-inspection"
                    ></td>
                    <!-- 코너웨이트 카테고리 → 공차중량 값 + 드롭다운 -->
                    <td
                      v-else-if="inspection.cornerWeight?.categoryId === cat.id"
                      v-show="showInspection"
                      class="col-inspection col-corner-weight"
                      @click="toggleCornerWeight(entry.num)"
                    >
                      <span v-if="getCurbWeight(entry.num)" class="cw-value">{{ getCurbWeight(entry.num) }} kg</span>
                      <span v-else class="badge badge-empty">-</span>
                      <div
                        v-if="expandedRows.has(entry.num) && getCornerWeight(entry.num)"
                        class="cw-dropdown"
                        @click.stop
                      >
                        <div class="cw-dropdown-grid">
                          <div class="cw-cell"><span class="cw-label">FL</span><span class="cw-val">{{ getCornerWeight(entry.num).fl ? getCornerWeight(entry.num).fl + ' kg' : '-' }}</span></div>
                          <div class="cw-cell"><span class="cw-label">FR</span><span class="cw-val">{{ getCornerWeight(entry.num).fr ? getCornerWeight(entry.num).fr + ' kg' : '-' }}</span></div>
                          <div class="cw-cell"><span class="cw-label">RL</span><span class="cw-val">{{ getCornerWeight(entry.num).rl ? getCornerWeight(entry.num).rl + ' kg' : '-' }}</span></div>
                          <div class="cw-cell"><span class="cw-label">RR</span><span class="cw-val">{{ getCornerWeight(entry.num).rr ? getCornerWeight(entry.num).rr + ' kg' : '-' }}</span></div>
                          <template v-if="getFRRatio(entry.num)">
                            <hr class="cw-divider">
                            <div class="cw-cell"><span class="cw-label">F</span><span class="cw-val">{{ getFRRatio(entry.num).front }}%</span></div>
                            <div class="cw-cell"><span class="cw-label">R</span><span class="cw-val">{{ getFRRatio(entry.num).rear }}%</span></div>
                            <hr class="cw-divider">
                            <div class="cw-cell"><span class="cw-label">L</span><span class="cw-val">{{ getLRRatio(entry.num).left }}%</span></div>
                            <div class="cw-cell"><span class="cw-label">R</span><span class="cw-val">{{ getLRRatio(entry.num).right }}%</span></div>
                          </template>
                        </div>
                      </div>
                    </td>
                    <!-- 일반 카테고리 → PASS/FAIL -->
                    <td
                      v-else
                      v-show="showInspection"
                      class="col-inspection"
                    >
                      <span
                        v-if="getInspectionResult(entry.num, cat.id)"
                        class="badge"
                        :class="getInspectionResult(entry.num, cat.id) === 'PASS' ? 'badge-success' : 'badge-danger'"
                      >{{ getInspectionResult(entry.num, cat.id) }}</span>
                      <span v-else class="badge badge-empty">-</span>
                    </td>
                  </template>
                  <td class="col-total">
                    <span class="total-value">{{ getTotalScore(entry.num) }}</span>
                  </td>
                  <td
                    v-for="evt in dynamicEvents"
                    :key="'evt-'+evt.type+'-'+entry.num"
                    class="col-event"
                  >
                    <template v-if="displayMode === 'record'">
                      <span
                        v-if="getTeamEvent(evt, entry.num)?.status || getAdjustedResult(evt.type, getTeamEvent(evt, entry.num)) != null"
                        class="record-value"
                        :class="(getTeamEvent(evt, entry.num)?.status || '').toLowerCase()"
                      >{{ formatResult(getAdjustedResult(evt.type, getTeamEvent(evt, entry.num)), getTeamEvent(evt, entry.num)?.status) }}</span>
                      <span v-else class="record-value dns">-</span>
                    </template>
                    <template v-else>
                      <span v-if="getEventScore(evt.type, entry.num) != null" class="score-value">{{ getEventScore(evt.type, entry.num) }}</span>
                      <span v-else class="record-value dns">-</span>
                    </template>
                  </td>
                  <td class="col-event">
                    <template v-if="displayMode === 'record'">
                      <span
                        v-if="getTeamEvent(enduranceEvent, entry.num)?.status || getAdjustedResult('내구', getTeamEvent(enduranceEvent, entry.num)) != null"
                        class="record-value"
                        :class="(getTeamEvent(enduranceEvent, entry.num)?.status || '').toLowerCase()"
                      >{{ formatResult(getAdjustedResult('내구', getTeamEvent(enduranceEvent, entry.num)), getTeamEvent(enduranceEvent, entry.num)?.status) }}</span>
                      <span v-else class="record-value dns">-</span>
                    </template>
                    <template v-else>
                      <span v-if="getEventScore('내구', entry.num) != null" class="score-value">{{ getEventScore('내구', entry.num) }}</span>
                      <span v-else class="record-value dns">-</span>
                    </template>
                  </td>
                  <td class="col-manual" :class="{ 'manual-over-max': isReportOverMax(entry.num) }" :title="isReportOverMax(entry.num) ? '보고서 총점을 초과한 기존 점수입니다.' : ''">
                    <input
                      class="manual-input"
                      type="number"
                      :max="getSetting('보고서', 'total') ?? undefined"
                      :value="manualDisplayValue(entry.num, 'report', getManualScore(entry.num, 'report'))"
                      :disabled="isReadOnly"
                      @focus="handleManualFocus(entry.num, 'report', $event)"
                      @input="handleManualInput(entry.num, 'report', $event)"
                      @blur="handleManualBlur(entry.num, 'report', $event)"
                      @keyup.enter="$event.target.blur()"
                      placeholder="-"
                    />
                  </td>
                  <td class="col-manual">
                    <span
                      v-if="getEnergyResult(entry.num)?.status === 'DSQ'"
                      class="badge badge-danger energy-result"
                      :title="getEnergyTitle(entry.num)"
                    >DSQ</span>
                    <span
                      v-else-if="getEnergyScore(entry.num) != null"
                      class="score-value energy-result"
                      :title="getEnergyTitle(entry.num)"
                    >{{ getEnergyScore(entry.num) }}</span>
                    <span v-else class="record-value dns energy-result" :title="getEnergyTitle(entry.num)">{{ getEnergyResult(entry.num)?.status === 'PENDING' ? '대기' : '-' }}</span>
                  </td>
                  <td class="col-manual">
                    <input
                      class="manual-input"
                      type="number"
                      :value="manualDisplayValue(entry.num, 'bonus', getManualScore(entry.num, 'bonus'))"
                      :disabled="isReadOnly"
                      @focus="handleManualFocus(entry.num, 'bonus', $event)"
                      @input="handleManualInput(entry.num, 'bonus', $event)"
                      @blur="handleManualBlur(entry.num, 'bonus', $event)"
                      @keyup.enter="$event.target.blur()"
                      placeholder="-"
                    />
                  </td>
                  <td class="col-manual">
                    <input
                      class="manual-input"
                      type="number"
                      :value="manualDisplayValue(entry.num, 'deduction', getManualScore(entry.num, 'deduction'))"
                      :disabled="isReadOnly"
                      @focus="handleManualFocus(entry.num, 'deduction', $event)"
                      @input="handleManualInput(entry.num, 'deduction', $event)"
                      @blur="handleManualBlur(entry.num, 'deduction', $event)"
                      @keyup.enter="$event.target.blur()"
                      placeholder="-"
                    />
                  </td>
              </tr>
              <tr v-if="detailExpandedTeam === entry.num" class="detail-row">
                <td :colspan="totalColumns">
                  <div class="detail-content" v-if="hasAnyRuns(entry.num)">
                    <table class="detail-runs-table">
                      <thead>
                        <tr>
                          <th>종목</th>
                          <th>시각</th>
                          <th>기록</th>
                          <th>콘터치</th>
                          <th>코스 이탈</th>
                          <th>최종</th>
                          <th>
                            <div class="detail-sort-toggle" @click.stop>
                              <button class="detail-sort-btn" :class="{ active: detailSortMode === 'time' }" @click="detailSortMode = 'time'">시간순</button>
                              <button class="detail-sort-btn" :class="{ active: detailSortMode === 'score' }" @click="detailSortMode = 'score'">성적순</button>
                            </div>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <template v-for="evt in allEvents" :key="evt.type">
                          <tr
                            v-for="(run, idx) in getSortedRuns(evt.type, entry.num)"
                            :key="evt.type + '-' + idx"
                            :data-evt-group="entry.num + ':' + evt.type"
                            :class="{ 'run-best': !run.status && run.origIndex === getBestRunIndex(evt.type, entry.num), 'evt-first-row': idx === 0 }"
                            @mouseenter="hoveredEvtGroup = entry.num + ':' + evt.type"
                            @mouseleave="hoveredEvtGroup = null"
                          >
                            <td v-if="idx === 0" class="col-evt-type" :class="{ 'evt-group-hover': hoveredEvtGroup === entry.num + ':' + evt.type }" :rowspan="getSortedRuns(evt.type, entry.num).length">{{ evt.type }}</td>
                            <td :class="{ 'run-classified': run.status }">{{ run.time ? formatTime(run.time) : '-' }}</td>
                            <td class="run-time" :class="{ 'run-classified': run.status }">{{ run.result != null ? formatResult(run.result) : '-' }}</td>
                            <td :class="{ 'run-classified': run.status }">{{ run.cones || 0 }}</td>
                            <td :class="{ 'run-classified': run.status }">{{ run.oc || 0 }}</td>
                            <td class="run-time" :class="{ 'run-classified': run.status }">{{ !run.status && run.result != null ? formatResult(getRunAdjusted(evt.type, run)) : '-' }}</td>
                            <td :class="{ 'run-classified': run.status }">
                              <span v-if="!run.status && run.origIndex === getBestRunIndex(evt.type, entry.num)" class="badge badge-success">최고</span>
                              <span v-else-if="run.status" class="badge badge-danger">{{ run.status }}</span>
                            </td>
                          </tr>
                        </template>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="detail-empty">경기 기록이 없습니다</div>
                </td>
              </tr>
              </template>
              <tr v-if="entryList.length === 0">
                <td :colspan="9 + inspection.categories.length + dynamicEvents.length" class="empty-state">
                  {{ loading ? "데이터를 불러오는 중..." : "팀 데이터가 없습니다." }}
                </td>
              </tr>
            </tbody>
          </table>
          </div>
        </div>
      </div>
    </div>

    <!-- 페널티 + 점수 설정 -->
    <div class="bottom-row" v-if="events.length > 0 && canManage">
      <div class="card setting-card">
        <div class="card-body table-body">
          <div class="table-container">
            <table class="data-table setting-table">
              <thead>
                <tr>
                  <th class="col-setting-label">페널티 (초)</th>
                  <th v-for="evt in dynamicEvents" :key="'penalty-h-'+evt.type" class="col-setting-value">{{ evt.type }}</th>
                  <th class="col-setting-value">내구</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="{ field, label } in [{ field: 'cone_penalty', label: '콘터치' }, { field: 'oc_penalty', label: '코스이탈' }, { field: 'start_delay', label: '출발지연' }]" :key="field">
                  <td class="col-setting-label">{{ label }}</td>
                  <template v-for="evtType in [...dynamicEvents.map(e => e.type), '내구']" :key="'p-'+field+'-'+evtType">
                    <td v-if="field !== 'start_delay' || evtType === '내구'" class="col-setting-value setting-cell" @click="startSettingEdit('p:'+field+':'+evtType, getPenalty(evtType, field))">
                      <input
                        v-if="editingSettingCell === 'p:'+field+':'+evtType"
                        :ref="settingInputRef"
                        class="setting-input"
                        type="number"
                        step="any"
                        min="0"
                        :value="settingDisplayValue('p:'+field+':'+evtType, getPenalty(evtType, field))"
                        @input="handleSettingInput('p:'+field+':'+evtType, $event)"
                        @blur="handlePenaltySave(evtType, field, $event.target.value)"
                        @keyup.enter="$event.target.blur()"
                      />
                      <span v-else class="setting-text">{{ getPenalty(evtType, field) || 0 }}</span>
                    </td>
                    <td v-else class="col-setting-value">-</td>
                  </template>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="card setting-card">
        <div class="card-body table-body">
          <div class="table-container">
            <table class="data-table setting-table">
              <thead>
                <tr>
                  <th class="col-setting-label">점수</th>
                  <th v-for="evtType in [...dynamicEvents.map(e => e.type), '내구', '보고서', '에너지']" :key="'score-h-'+evtType" class="col-setting-value">{{ evtType }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="{ key, label } in [{ key: 'total', label: '총점' }, { key: 'finish', label: '완주점수' }, { key: 'cutoff', label: '컷오프 (%)' }]" :key="key">
                  <td class="col-setting-label">{{ label }}</td>
                  <template v-for="evtType in [...dynamicEvents.map(e => e.type), '내구', '보고서', '에너지']" :key="'s-'+key+'-'+evtType">
                    <td
                      v-if="key === 'total' || !['보고서', '에너지'].includes(evtType)"
                      class="col-setting-value setting-cell"
                      @click="startSettingEdit('s:'+key+':'+evtType, getSetting(evtType, key))"
                    >
                      <input
                        v-if="editingSettingCell === 's:'+key+':'+evtType"
                        :ref="settingInputRef"
                        class="setting-input"
                        type="number"
                        step="any"
                        min="0"
                        :value="settingDisplayValue('s:'+key+':'+evtType, getSetting(evtType, key))"
                        @input="handleSettingInput('s:'+key+':'+evtType, $event)"
                        @blur="handleSettingSave(evtType, key, $event.target.value)"
                        @keyup.enter="$event.target.blur()"
                      />
                      <span v-else class="setting-text">{{ getSetting(evtType, key) ?? '-' }}</span>
                    </td>
                    <td v-else class="col-setting-value setting-na">-</td>
                  </template>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.score-page {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.top-row {
  display: flex;
  gap: 1rem;
  align-items: stretch;
}

.top-row > .filter-bar {
  flex: 1;
  min-width: 0;
  align-items: center;
  align-content: center;
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 1rem 1.25rem;
  align-items: flex-end;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.score-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 1rem;
}

.score-card-header .header-left h3 {
  white-space: nowrap;
}

.publication-actions,
.publication-toggle {
  display: flex;
  align-items: center;
}

.publication-actions {
  flex: 0 0 auto;
  gap: 0.75rem;
  margin-left: auto;
  white-space: nowrap;
}

.publication-toggle {
  gap: 0.5rem;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  font-weight: 600;
  user-select: none;
}

.toggle-switch {
  position: relative;
  display: inline-block;
  width: 40px;
  height: 22px;
  cursor: pointer;
  flex-shrink: 0;
}

.toggle-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.toggle-slider {
  position: absolute;
  inset: 0;
  background: var(--border-color);
  border-radius: 999px;
  transition: background-color 0.2s;
}

.toggle-slider::before {
  content: "";
  position: absolute;
  width: 16px;
  height: 16px;
  left: 3px;
  bottom: 3px;
  background: #fff;
  border-radius: 50%;
  transition: transform 0.2s;
}

.toggle-switch input:checked + .toggle-slider {
  background: var(--accent-success);
}

.toggle-switch input:checked + .toggle-slider::before {
  transform: translateX(18px);
}

.toggle-switch input:focus-visible + .toggle-slider {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}

.toggle-switch input:disabled + .toggle-slider {
  cursor: wait;
  opacity: 0.55;
}

.public-link {
  min-width: 3.25rem;
}

.count-badge {
  background: var(--accent-primary);
  color: white;
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.25rem 0.625rem;
  border-radius: 12px;
}

.table-body {
  padding: 0 !important;
  overflow: auto;
}

.score-table {
  min-width: 700px;
}

.score-table th {
  white-space: nowrap;
  font-size: 0.875rem;
  /* border-collapse 테두리는 떠 있는 헤더에 안 남는다. 그림자로 대신 그린다 */
  border-bottom: 0;
  box-shadow: inset 0 -1px 0 var(--border-color);
}

.score-table th.sortable {
  cursor: pointer;
  user-select: none;
  transition: background-color 0.15s ease;
}

.score-table th.sortable:hover {
  background: var(--bg-hover);
}

.sort-icon {
  display: inline-block;
  width: 1em;
  text-align: center;
  opacity: 0.5;
  font-size: 0.75rem;
  margin-left: 0.25rem;
}

.col-num,
.col-team,
.col-type,
.col-inspection,
.col-event,
.col-manual {
  width: 1%;
  white-space: nowrap;
}

.col-num {
  text-align: left !important;
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--bg-card);
}

.score-table thead .col-num {
  z-index: 3;
}

.sticky-host {
  position: relative;
}

.col-team {
  font-size: 0.875rem;
}

.col-type,
.col-inspection,
.col-event,
.col-manual {
  text-align: center !important;
}

.badge-empty {
  background: var(--bg-hover);
  color: var(--text-tertiary);
}

.col-total {
  text-align: center !important;
  white-space: nowrap;
  width: 1%;
  background: rgba(94, 106, 210, 0.04);
}

/* 헤더가 행 위에 떠 있어 반투명하면 행이 비친다. 불투명 배경 위에 틴트를 얹는다.
   다른 헤더 셀은 .data-table th 가 이미 불투명하게 칠한다. */
.score-table thead .col-total {
  font-weight: 700;
  background-color: var(--bg-secondary);
  background-image: linear-gradient(rgba(94, 106, 210, 0.04), rgba(94, 106, 210, 0.04));
}

.total-value {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.9375rem;
  font-weight: 700;
  color: var(--accent-primary);
}

.record-value {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 700;
  color: var(--accent-success);
}

.record-value.dnf,
.record-value.dsq {
  color: var(--accent-danger);
}

.record-value.dns {
  color: var(--text-tertiary);
  font-weight: 400;
}

.type-filter-gap {
  margin-left: 1rem;
}

.type-filter-group {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  height: 2.125rem;
}

.action-group {
  margin-left: auto;
}

.action-buttons {
  display: flex;
  gap: 0.375rem;
  height: 2.125rem;
}

/* Mode toggle */
.mode-toggle {
  display: flex;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  overflow: hidden;
  height: 2.125rem;
}

.mode-btn {
  padding: 0 0.75rem;
  border: none;
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.mode-btn + .mode-btn {
  border-left: 1px solid var(--border-color);
}

.mode-btn.active {
  background: var(--accent-primary);
  color: white;
}

.action-link {
  display: inline-flex;
  align-items: center;
  padding: 0 0.75rem;
  height: 100%;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: 0.875rem;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  transition: all 0.15s ease;
}

.action-link:hover {
  background: var(--accent-primary);
  color: white;
  border-color: var(--accent-primary);
}

.nav-link {
  width: 5.5rem;
  justify-content: center;
}

.action-icon {
  width: 14px;
  height: 14px;
  margin-right: 0.25rem;
  flex-shrink: 0;
}

.score-value {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--accent-primary);
}

/* Filter checkbox */
.filter-checkbox {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-primary);
  user-select: none;
  height: 2.125rem;
}

.filter-checkbox input[type="checkbox"] {
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

/* Corner weight */
.col-corner-weight {
  cursor: pointer;
  user-select: none;
  position: relative;
}

.col-corner-weight:hover {
  background: var(--bg-hover);
}

.cw-value {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 500;
}

.cw-dropdown {
  position: absolute;
  top: 100%;
  left: 50%;
  transform: translateX(-50%);
  z-index: 100;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15);
  padding: 0.625rem 0.875rem;
  min-width: 160px;
}

.cw-dropdown-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.5rem 1rem;
}

.cw-cell {
  display: flex;
  align-items: center;
  gap: 0.375rem;
}

.cw-label {
  font-size: 0.6875rem;
  font-weight: 600;
  color: var(--text-tertiary);
  text-transform: uppercase;
}

.cw-val {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 500;
}

.cw-divider {
  grid-column: 1 / -1;
  border: none;
  border-top: 1px solid var(--border-color);
  margin: 0.125rem 0;
}

/* Manual score inline edit */
.manual-input {
  width: 4rem;
  padding: 0.125rem 0.25rem;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text-primary);
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 500;
  text-align: center;
  outline: none;
  cursor: pointer;
  -moz-appearance: textfield;
}

.manual-input:focus {
  border-color: var(--accent-primary);
  background: var(--bg-input);
  cursor: text;
}

.manual-input::placeholder {
  color: var(--text-tertiary);
}

.manual-over-max {
  background: rgba(239, 68, 68, 0.1);
}

.manual-over-max .manual-input {
  color: var(--accent-danger);
  font-weight: 700;
}

.manual-input::-webkit-outer-spin-button,
.manual-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

/* Bottom row: penalty + score settings */
.bottom-row {
  display: flex;
  gap: 1rem;
  align-items: flex-start;
}

.bottom-row > .setting-card {
  min-width: 0;
  overflow: hidden;
}

.bottom-row > .setting-card:first-child {
  flex: 0 1 40%;
}

.bottom-row > .setting-card:last-child {
  flex: 1 1 60%;
  min-width: 0;
  overflow: hidden;
}

.setting-table {
  min-width: max-content;
  width: 100%;
}

.col-setting-label {
  white-space: nowrap;
  width: 1%;
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--bg-card);
}

.setting-table thead .col-setting-label {
  font-size: 1rem;
  font-weight: 600;
  color: var(--text-primary);
  z-index: 3;
}

.setting-table tbody .col-setting-label {
  font-weight: 600;
  font-size: 0.875rem;
  color: var(--text-secondary);
}

.col-setting-value {
  text-align: center !important;
  white-space: nowrap;
  min-width: 5.25rem;
}

.setting-input {
  width: 3.5rem;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: var(--bg-input);
  color: var(--text-primary);
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 500;
  text-align: center;
  outline: none;
  -moz-appearance: textfield;
}

.setting-input:focus {
  border-color: var(--accent-primary);
}

.setting-input::placeholder {
  color: var(--text-tertiary);
}

.setting-input::-webkit-outer-spin-button,
.setting-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.setting-cell {
  cursor: pointer;
}

.setting-cell:hover {
  background: var(--bg-hover);
}

.setting-text {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-primary);
}

.setting-na {
  color: var(--text-tertiary);
  background: var(--bg-secondary);
}

.energy-result {
  cursor: help;
}

@media (max-width: 1100px) {
  .bottom-row {
    flex-direction: column;
  }

  .bottom-row > .setting-card:first-child,
  .bottom-row > .setting-card:last-child {
    width: 100%;
    flex-basis: auto;
  }
}


/* Team row expandable */
.team-row {
  cursor: pointer;
}

.team-row:hover {
  background: var(--bg-hover);
}

.expanded-row {
  background: rgba(94, 106, 210, 0.04);
}

.expanded-row .col-num {
  background: var(--bg-card);
}

/* Detail row */
.detail-row {
  background: var(--bg-secondary);
}

.detail-row:hover {
  background: var(--bg-secondary);
}

.detail-row > td {
  padding: 1.5rem 0 !important;
}

.detail-row .detail-content,
.detail-row .detail-empty {
  position: sticky;
  left: 0;
  max-width: 100vw;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 2rem;
  box-sizing: border-box;
}

.detail-sort-toggle {
  display: inline-flex;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  overflow: hidden;
}

.detail-sort-btn {
  padding: 0.125rem 0.5rem;
  border: none;
  background: var(--bg-input);
  color: var(--text-tertiary);
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.detail-sort-btn + .detail-sort-btn {
  border-left: 1px solid var(--border-color);
}

.detail-sort-btn.active {
  background: var(--accent-primary);
  color: white;
}

.detail-runs-table {
  border-collapse: collapse;
  font-size: 0.875rem;
}

.detail-runs-table th,
.detail-runs-table td {
  padding: 0.375rem 1rem;
  text-align: center;
  white-space: nowrap;
  border-bottom: 1px solid var(--border-color);
}

.detail-runs-table .evt-first-row td {
  border-top: 2px solid var(--border-color);
}

.detail-runs-table .evt-first-row .col-evt-type {
  border-top: 2px solid var(--border-color);
}

.detail-runs-table th {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--text-tertiary);
}

.detail-runs-table .col-evt-type {
  font-weight: 600;
  color: var(--text-secondary);
  border-right: 1px solid var(--border-color);
  vertical-align: middle;
}

.detail-runs-table .col-evt-type.evt-group-hover {
  background: var(--bg-hover);
}

.detail-runs-table .run-time {
  font-family: "JetBrains Mono", monospace;
  font-weight: 500;
}

.run-best td:not(.col-evt-type) {
  background: rgba(34, 197, 94, 0.08);
}

td.run-classified {
  opacity: 0.45;
}

.detail-empty {
  text-align: center;
  color: var(--text-tertiary);
  padding: 1rem;
  font-size: 0.9375rem;
}

@media (max-width: 640px) {
  .top-row,
  .bottom-row {
    flex-direction: column;
    align-items: stretch;
  }

  .filter-bar {
    flex-direction: column;
    align-items: stretch;
  }

  .filter-group {
    width: 100%;
  }

  .mode-toggle {
    width: fit-content;
  }

  .filter-input {
    width: 100%;
    box-sizing: border-box;
  }

}
</style>
