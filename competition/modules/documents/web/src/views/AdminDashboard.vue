<script setup>
import { teamRows, teamLabel, teamMatches, compareTeamRows } from "@shared/browser/team-table.js";
import TeamSummary from "@shared/browser/TeamSummary.vue";
import { ref, onMounted, onUnmounted, computed, watch } from "vue";
import { createLatestRequest } from "@shared/browser/latest-request.js";
import { useDocumentYear, dashboardForYear } from "../useDocumentYear.js";
import { useNotification } from "@shared/browser/useNotification.js";
import { BASE_URL, request, fetchEntryYears, fetchAdminEntries, fetchVehicleTypes } from "../api.js";
import { usePersistentTypeFilters } from "@shared/browser/usePersistentTypeFilters.js";
import { useTableHeadBand } from "@shared/browser/useTableHeadBand.js";
import { parseDbTimestamp } from "@shared/common/parse-timestamp.js";
import { formatDateLines } from "@shared/common/format-date.js";
import { permissionComputed } from "@shared/browser/officialsStore.js";
import { currentCompetitionYear, isCompetitionPreparationYear } from "@shared/common/competition-year.mjs";

const { notyf } = useNotification();
const canManage = permissionComputed("documents.manage");

const tableRef = ref(null);
const tableScrollerRef = ref(null);
const headBandRef = ref(null);
useTableHeadBand({ tableRef, scrollerRef: tableScrollerRef, bandRef: headBandRef });

const view = useDocumentYear(year => dashboardForYear(year, { request, fetchAdminEntries, fetchVehicleTypes }));
const { data, loading, failure } = view;
const mappings = createLatestRequest();
const selections = createLatestRequest();
const years = ref([]);
const selectedYear = ref(null);
const isReadOnly = computed(() => selectedYear.value != null && !isCompetitionPreparationYear(selectedYear.value));
const canEdit = computed(() => canManage.value && !isReadOnly.value);
const sessions = computed(() => data.value?.sessions ?? []);
const entries = computed(() => data.value?.entries ?? {});
const studentTeams = computed(() => data.value?.studentTeams ?? []);
const students = computed(() => data.value?.students ?? []);
const searchQuery = ref("");
const showAccount = ref(localStorage.getItem("documents-show-account") !== "false");
watch(showAccount, (v) => localStorage.setItem("documents-show-account", v));

// 정렬
const sortKey = ref(null);
const sortOrder = ref("asc");

function handleSort(key) {
  if (sortKey.value === key) sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  else { sortKey.value = key; sortOrder.value = "asc"; }
}
function getSortIcon(key) {
  if (sortKey.value !== key) return "↕";
  return sortOrder.value === "asc" ? "↑" : "↓";
}

// 유형 필터
const vehicleTypes = computed(() => {
  const types = new Set();
  for (const e of Object.values(entries.value)) { if (e.type) types.add(e.type); }
  return [...types].sort();
});
const typeFilters = usePersistentTypeFilters("documents-admin-type-filter", vehicleTypes);

// 유형 색상 (엔트리 서비스에서 가져옴)
const typeColorMap = computed(() => data.value?.typeColors ?? {});
function getTypeColor(type) {
  if (!type) return "blue";
  return typeColorMap.value[type] || "blue";
}

async function loadYears() {
  const current = selections.begin();
  loading.value = true;
  try {
    const list = await fetchEntryYears();
    if (!current()) return;
    years.value = list;
    const thisYear = currentCompetitionYear();
    const year = list.includes(thisYear) ? thisYear : (list[0] ?? null);
    if (year === selectedYear.value) await view.load(year);
    else selectedYear.value = year;
  } catch (e) {
    if (!current()) return;
    failure.value = e.message || "연도를 가져올 수 없습니다.";
    loading.value = false;
  }
}

watch(selectedYear, year => {
  selections.invalidate();
  mappings.invalidate();
  closeAllDropdowns();
  purging.value = false;
  view.load(year);
}, { flush: "sync" });

// 엔트리 리스트 (필터 + 검색 + 정렬)
const entryList = computed(() => {
  let list = teamRows(entries.value);

  // 유형 필터
  if (vehicleTypes.value.length > 0) {
    list = list.filter((e) => !e.type || typeFilters.value[e.type] !== false);
  }

  // 검색
  if (searchQuery.value) {
    list = list.filter(teamMatches(searchQuery.value));
  }

  // 정렬
  if (!sortKey.value) return list.sort((a, b) => a.num - b.num);
  return list.sort((a, b) => compareTeamRows(a, b, sortKey.value, sortOrder.value));
});

// 팀별 매핑
const teamStudentMap = computed(() => {
  const map = {};
  for (const st of studentTeams.value) map[st.team_num] = st.email;
  return map;
});
const assignedEmails = computed(() => new Set(studentTeams.value.map((st) => st.email)));
const studentByEmail = computed(() => {
  const map = {};
  for (const s of students.value) map[s.email] = s;
  return map;
});
function studentDisplayName(email) {
  const s = studentByEmail.value[email];
  if (!s) return email;
  if (s.realname) return s.phone ? `${s.realname} (${s.phone})` : s.realname;
  return s.name || email;
}

// 검색 가능 드롭다운
const dropdownSearch = ref({});
const dropdownOpen = ref({});

function getFilteredStudents(teamNum) {
  const q = (dropdownSearch.value[teamNum] || "").toLowerCase();
  return students.value.filter((s) => {
    if (assignedEmails.value.has(s.email) && teamStudentMap.value[teamNum] !== s.email) return false;
    if (!q) return true;
    return s.email.toLowerCase().includes(q) || (s.name || "").toLowerCase().includes(q);
  });
}

const dropdownStyle = ref({});

function openDropdown(teamNum, event) {
  dropdownOpen.value = { [teamNum]: true };
  dropdownSearch.value[teamNum] = "";

  const rect = event.currentTarget.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const style = { left: `${rect.left}px`, width: `${rect.width}px` };

  if (spaceBelow < 220) {
    style.bottom = `${window.innerHeight - rect.top + 4}px`;
  } else {
    style.top = `${rect.bottom + 4}px`;
  }
  dropdownStyle.value = style;
}

function closeAllDropdowns() {
  dropdownOpen.value = {};
}

async function assignStudent(teamNum, email) {
  dropdownOpen.value[teamNum] = false;
  const model = data.value;
  const expected = teamStudentMap.value[teamNum] ?? null;
  if (!model || !canEdit.value || expected === email) return;
  const assignment = {
    year: model.year, team_num: teamNum, team_id: model.entries[teamNum].id,
    expected_email: expected, email,
  };
  try {
    await request("/api/admin/student-teams", {
      method: "PUT", body: JSON.stringify(assignment),
    });
  } catch (e) {
    if (model === data.value) notyf.error(e.message);
  }
  if (model !== data.value) return;
  const current = mappings.begin();
  try {
    const res = await request(`/api/admin/student-teams?year=${model.year}`);
    const rows = await res.json();
    if (current() && model === data.value) model.studentTeams = rows;
  } catch (e) {
    if (current() && model === data.value) failure.value = e.message || "담당자 목록을 다시 불러오세요.";
  }
}

function isTargetTeam(session, teamNum) {
  return Object.hasOwn(session.teams, teamNum);
}

function getSubmissionForTeam(session, teamNum) {
  return session.teams[teamNum];
}

function isSessionClosed(s) {
  const deadline = s.late_end_at || s.end_at;
  const deadlineTime = parseDbTimestamp(deadline)?.getTime();
  return deadlineTime ? Date.now() > deadlineTime : false;
}

function submissionCellClass(session, sub) {
  if (sub) return sub.is_late ? "cell-late" : "cell-submitted";
  if (isSessionClosed(session)) return "cell-missed";
  return "cell-none";
}

const purging = ref(false);

async function purgeYearFiles() {
  const model = data.value;
  if (!model || purging.value) return;
  if (!confirm(`${selectedYear.value}년도의 모든 제출 파일을 삭제합니다. 제출 기록은 유지됩니다. 계속하시겠습니까?`)) return;
  purging.value = true;
  try {
    const res = await request(`/api/admin/years/${model.year}/files`, { method: "DELETE" });
    const result = await res.json();
    if (model !== data.value) return;
    notyf.success(`파일 데이터를 삭제했습니다. (세션 ${result.sessions}개, 파일 ${result.files}건)`);
    purging.value = false;
    await view.load(model.year);
  } catch (e) {
    if (model === data.value) {
      notyf.error(e.message);
      purging.value = false;
    }
  }
}

function downloadYearArchive() {
  if (!selectedYear.value) return;
  window.open(`${BASE_URL}/admin/years/${selectedYear.value}/archive`, "_blank");
}

onMounted(() => {
  loadYears();
  document.addEventListener("click", closeAllDropdowns);
});
onUnmounted(() => {
  view.invalidate();
  mappings.invalidate();
  selections.invalidate();
  data.value = null;
  document.removeEventListener("click", closeAllDropdowns);
});
</script>

<template>
  <div class="admin-container">
    <div class="top-row">
      <div class="filter-bar">
        <div class="filter-group">
          <label class="filter-label">엔트리</label>
          <select class="filter-input" v-model="selectedYear">
            <option v-for="y in years" :key="y" :value="y">{{ y }}</option>
          </select>
        </div>
        <div class="filter-group">
          <label class="filter-label">검색</label>
          <input class="filter-input" v-model="searchQuery" placeholder="엔트리 / 학교 / 팀명" />
        </div>
        <div class="filter-group type-filter-gap" v-if="vehicleTypes.length">
          <label class="filter-label">유형</label>
          <div class="type-filter-group" data-testid="documents-team-type-filter">
            <label v-for="t in vehicleTypes" :key="t" class="filter-checkbox">
              <input type="checkbox" v-model="typeFilters[t]" />
              <span class="badge" :class="'badge-type-' + getTypeColor(t)">{{ t }}</span>
            </label>
          </div>
        </div>
        <div class="filter-group type-filter-gap">
          <label class="filter-label">표시</label>
          <label class="filter-checkbox">
            <input type="checkbox" v-model="showAccount" />
            <span>계정</span>
          </label>
        </div>
        <div class="filter-group action-group">
          <label class="filter-label">&nbsp;</label>
          <div class="action-buttons">
            <button class="btn btn-ghost btn-sm" :disabled="!selectedYear" @click="downloadYearArchive">전체 다운로드</button>
            <router-link v-if="canManage" to="/admin/create" class="btn btn-primary btn-sm">세션 생성</router-link>
          </div>
        </div>
      </div>
    </div>

    <div v-if="isReadOnly" class="readonly-banner">읽기 전용 모드</div>

    <div v-if="loading" class="loading">
      <div class="loading-spinner"></div>
    </div>

    <div v-else-if="failure" role="alert" class="card card-body">
      {{ failure }}
      <button class="btn btn-ghost" @click="selectedYear ? view.load(selectedYear) : loadYears()">다시 시도</button>
    </div>
    <template v-else>
      <div class="card team-table-card">
        <div class="card-header header-row">
          <h3>팀 목록 <span class="count-badge">{{ entryList.length }}</span></h3>
        </div>
        <div class="card-body table-body team-table-body">
          <div class="sticky-host team-table-sticky-host">
            <div ref="headBandRef" class="team-table-head-band" data-testid="documents-team-sticky-header"></div>
            <div ref="tableScrollerRef" class="table-container team-table-scroll" data-testid="documents-team-table-scroll">
            <table ref="tableRef" class="data-table main-table team-table">
              <thead>
                <tr>
                  <th class="col-num sortable" @click="handleSort('num')">엔트리 <span class="sort-icon">{{ getSortIcon('num') }}</span></th>
                  <th class="col-team sortable" @click="handleSort('team')">학교 / 팀 <span class="sort-icon">{{ getSortIcon('team') }}</span></th>
                  <th class="col-type sortable" @click="handleSort('type')">유형 <span class="sort-icon">{{ getSortIcon('type') }}</span></th>
                  <th v-if="showAccount" class="col-account">계정</th>
                  <th v-for="s in sessions" :key="s.id" class="col-session">
                    <router-link :to="'/admin/session/' + s.id" class="session-link">{{ s.name }}</router-link>
                    <span class="session-date date-time-lines">
                      <span>{{ formatDateLines(s.end_at).date }}</span>
                      <span v-if="formatDateLines(s.end_at).time">{{ formatDateLines(s.end_at).time }}</span>
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="e in entryList" :key="e.num">
                  <td class="col-num">
                    <TeamSummary :number="e.num" :entry="e" :color="getTypeColor(e?.type)" />
                  </td>
                  <td class="col-team"><span class="entry-name">{{ teamLabel(e) }}</span></td>
                  <td class="col-type">
                    <span v-if="e.type" class="badge" :class="'badge-type-' + getTypeColor(e.type)">{{ e.type }}</span>
                  </td>
                  <td v-if="showAccount" class="col-account">
                    <div v-if="canEdit" class="student-select">
                      <div class="select-display" @click.stop="openDropdown(e.num, $event)">
                        <span v-if="teamStudentMap[e.num]" class="selected-email">{{ studentDisplayName(teamStudentMap[e.num]) }}</span>
                        <span v-else class="select-placeholder">-</span>
                        <button v-if="teamStudentMap[e.num]" class="clear-btn" @click.stop="assignStudent(e.num, null)" title="해제">&times;</button>
                      </div>
                      <div v-if="dropdownOpen[e.num]" class="select-dropdown" :style="dropdownStyle" @click.stop>
                        <input
                          class="select-search"
                          type="text"
                          v-model="dropdownSearch[e.num]"
                          placeholder="검색..."
                          autofocus
                        />
                        <div class="select-options">
                          <div
                            v-for="st in getFilteredStudents(e.num)"
                            :key="st.email"
                            class="select-option"
                            @mousedown.prevent="assignStudent(e.num, st.email)"
                          >
                            <span class="option-name">{{ st.realname ? (st.phone ? `${st.realname} (${st.phone})` : st.realname) : st.name || st.email }}</span>
                            <span v-if="st.realname" class="option-email">{{ st.email }}</span>
                          </div>
                          <div v-if="getFilteredStudents(e.num).length === 0" class="select-empty">결과 없음</div>
                        </div>
                      </div>
                    </div>
                    <span v-else>{{ teamStudentMap[e.num] ? studentDisplayName(teamStudentMap[e.num]) : "-" }}</span>
                  </td>
                  <td
                    v-for="s in sessions"
                    :key="s.id"
                    class="col-session"
                    :class="[isTargetTeam(s, e.num) ? ['cell-clickable', submissionCellClass(s, getSubmissionForTeam(s, e.num))] : 'cell-not-target']"
                    @click="isTargetTeam(s, e.num) && $router.push('/admin/session/' + s.id)"
                  >
                    <template v-if="!isTargetTeam(s, e.num)">
                      <span class="cell-empty"></span>
                    </template>
                    <template v-else-if="getSubmissionForTeam(s, e.num)">
                      <span class="cell-time date-time-lines">
                        <span>{{ formatDateLines(getSubmissionForTeam(s, e.num).submitted_at).date }}</span>
                        <span>{{ formatDateLines(getSubmissionForTeam(s, e.num).submitted_at).time }}</span>
                      </span>
                    </template>
                    <template v-else>
                      <span v-if="isSessionClosed(s)" class="cell-time">미제출</span>
                      <span v-else class="cell-empty">-</span>
                    </template>
                  </td>
                </tr>
                <tr v-if="entryList.length === 0">
                  <td :colspan="3 + (showAccount ? 1 : 0) + sessions.length" class="empty-state">선택한 조건에 해당하는 팀이 없습니다.</td>
                </tr>
              </tbody>
            </table>
            </div>
          </div>
        </div>
      </div>

      <!-- 파일 관리 -->
      <div v-if="canEdit" class="card danger-card">
        <div class="card-header">
          <h3>파일 관리</h3>
        </div>
        <div class="card-body danger-card-body">
          <p class="danger-description">선택한 연도의 모든 제출 파일을 삭제합니다. 제출 기록(시간, 제출자 등)은 유지되지만, 파일 데이터는 복구할 수 없습니다.</p>
          <button class="btn btn-danger btn-sm" :disabled="!selectedYear || purging" @click="purgeYearFiles">{{ purging ? "삭제 중..." : "파일 정리" }}</button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.admin-container {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

/* 필터 바 (성적표 동일) */
.top-row {
  display: flex;
  gap: 1rem;
  align-items: flex-end;
  flex-wrap: wrap;
}

.filter-bar {
  display: flex;
  gap: 1rem;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 1rem 1.25rem;
  align-items: center;
  align-content: center;
  flex-wrap: wrap;
  flex: 1;
}

.type-filter-gap {
  margin-left: 1rem;
}

.type-filter-group {
  display: flex;
  gap: 0.375rem;
  align-items: center;
  height: 2.125rem;
}

.filter-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  cursor: pointer;
  font-size: 0.8125rem;
  height: 2.125rem;
}

.filter-checkbox input { cursor: pointer; }

.action-group {
  margin-left: auto;
}

.action-buttons {
  display: flex;
  gap: 0.375rem;
  height: 2.125rem;
}

.count-badge {
  background: var(--accent-primary);
  color: white;
  font-size: 0.6875rem;
  font-weight: 600;
  padding: 0.125rem 0.5rem;
  border-radius: 12px;
  margin-left: 0.5rem;
}

/* 테이블 */
.table-body {
  padding: 0 !important;
  overflow: auto;
}

.main-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-secondary);
}

.main-table th.sortable {
  cursor: pointer;
  user-select: none;
}

.main-table th.sortable:hover {
  background: var(--bg-hover);
}

.sort-icon {
  display: inline-block;
  width: 1em;
  text-align: center;
  opacity: 0.5;
  font-size: 0.75rem;
}

.col-num,
.col-team,
.col-type,
.col-account,
.col-session {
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

.main-table thead .col-num {
  z-index: 3;
}

.sticky-host {
  position: relative;
}

.col-type,
.col-session {
  text-align: center !important;
}

.col-team {
  font-size: 0.875rem;
}

.header-row {
  display: flex;
  align-items: center;
}

.col-account {
  min-width: 180px;
  position: relative;
}

/* 세션 헤더 */
.session-link {
  display: block;
  color: var(--accent-primary);
  text-decoration: none;
  font-weight: 600;
  white-space: nowrap;
}

.session-link:hover {
  text-decoration: underline;
}

.session-date {
  font-size: 0.75rem;
  color: var(--text-tertiary);
  font-weight: 400;
  margin-top: 0.25rem;
}

.date-time-lines {
  display: inline-grid;
  gap: 0.0625rem;
  line-height: 1.2;
  white-space: nowrap;
}

.session-date.date-time-lines {
  display: grid;
  justify-items: center;
}

.cell-time.date-time-lines {
  display: inline-grid;
}

/* 검색 가능 드롭다운 */
.student-select { position: relative; }

.select-display {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  cursor: pointer;
  font-size: 0.75rem;
  min-height: 1.75rem;
  background: var(--bg-input);
  transition: border-color 0.15s ease;
}

.select-display:hover { border-color: var(--accent-primary); }

.selected-email {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.select-placeholder { color: var(--text-tertiary); flex: 1; }

.clear-btn {
  background: none;
  border: none;
  color: var(--text-tertiary);
  cursor: pointer;
  font-size: 1rem;
  line-height: 1;
  padding: 0 0.125rem;
  flex-shrink: 0;
}

.clear-btn:hover { color: var(--accent-danger); }

.select-dropdown {
  position: fixed;
  z-index: 100;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}

.select-search {
  width: 100%;
  padding: 0.5rem;
  border: none;
  border-bottom: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  font-size: 0.75rem;
  outline: none;
}

.select-options { max-height: 160px; overflow-y: auto; }

.select-option {
  padding: 0.375rem 0.5rem;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.0625rem;
  transition: background 0.1s ease;
}

.select-option:hover { background: var(--bg-hover); }
.option-name { font-size: 0.75rem; color: var(--text-primary); }
.option-email { font-size: 0.6875rem; color: var(--text-tertiary); }
.select-empty { padding: 0.5rem; text-align: center; font-size: 0.75rem; color: var(--text-tertiary); }

/* 제출 상태 셀 */
.cell-submitted { background: rgba(34, 197, 94, 0.08); }
.cell-late { background: rgba(234, 179, 8, 0.08); }
.cell-missed { background: rgba(239, 68, 68, 0.08); }
.cell-none { color: var(--text-tertiary); }
.cell-not-target {
  background: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 4px,
    var(--bg-hover) 4px,
    var(--bg-hover) 5px
  );
}
.cell-time { font-size: 0.8125rem; display: block; }
.cell-empty { font-size: 0.8125rem; }
.cell-clickable { cursor: pointer; }

/* 파일 관리 카드 */
.danger-card {
  border-color: rgba(239, 68, 68, 0.2);
}

.danger-card-body {
  display: flex;
  align-items: center;
  gap: 1rem;
}

.danger-description {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  flex: 1;
}

@media (max-width: 640px) {
  .filter-bar { flex-direction: column; align-items: stretch; }
  .action-group { margin-left: 0; }
}
</style>
