<script setup>
import { teamRows, teamLabel, compareTeamRows } from "@shared/browser/team-table.js";
import TeamSummary from "@shared/browser/TeamSummary.vue";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { createScoreRefresh, useTypeColors } from "../composables/useScoreSnapshot.js";
import { formatScoreResult as formatResult } from "../lib/scoreExport.js";
import { useRoute } from "vue-router";
import { fetchPublicScore, fetchVehicleTypes, publicScoreUrl } from "../api";
import { createSSEConnection, parseSSEData } from "@shared/browser/useSSE.js";
import { useTableHeadBand } from "@shared/browser/useTableHeadBand.js";
import { usePersistentTypeFilters } from "@shared/browser/usePersistentTypeFilters.js";

const route = useRoute();
const year = Number(route.params.year);

const loading = ref(true);
const unavailable = ref(false);
const loadFailed = ref(false);
const entries = ref({});
const events = ref([]);
const palette = useTypeColors(ref(year), fetchVehicleTypes);
const { colors: typeColorMap, types: configuredVehicleTypes } = palette;
const sortKey = ref(null);
const sortOrder = ref("asc");

const tableRef = ref(null);
const headScrollerRef = ref(null);
const headBandRef = ref(null);
useTableHeadBand({ tableRef, scrollerRef: headScrollerRef, bandRef: headBandRef });

const { on, useSSE, reconnect } = createSSEConnection(`${publicScoreUrl(year)}/events`);

const { load: loadData, refresh: scheduleRefresh, reset: cancelReads } = createScoreRefresh(async current => {
  try {
    palette.load();
    const data = await fetchPublicScore(year);
    if (!current()) return;
    entries.value = data.entries || {};
    events.value = (data.events || []).filter((event) => event.type !== "내구");
    unavailable.value = false;
    loadFailed.value = false;
  } catch (error) {
    if (!current()) return;
    unavailable.value = error.status === 404;
    loadFailed.value = !unavailable.value;
    entries.value = {};
    events.value = [];
  } finally {
    if (current()) loading.value = false;
  }
});

// 최초 연결이 지연되거나 재연결된 동안 놓친 변경까지 최신 스냅샷으로 동기화한다.
on("init", () => {
  palette.load({ force: true });
  loadData();
});
on("refresh", scheduleRefresh);
on("publication", (event) => {
  const data = parseSSEData(event);
  if (data?.year !== year) return;
  if (data.enabled) scheduleRefresh();
  else {
    // 이미 진행 중인 HTTP 응답이 비공개 전환 후 테이블을 되살리지 못하게 무효화한다.
    cancelReads();
    // 현재 슬롯은 즉시 반납하되 비공개 상태에서도 재시도하여 재공개를 자동 감지한다.
    palette.reset();
    reconnect();
    unavailable.value = true;
    loadFailed.value = false;
    loading.value = false;
    entries.value = {};
    events.value = [];
  }
});
useSSE();

onMounted(loadData);
onUnmounted(() => {
  cancelReads();
  palette.reset();
});

function recordFor(event, teamNum) {
  return event?.records?.[teamNum] || null;
}

function getTypeColor(type) {
  return typeColorMap.value[type] || "blue";
}

const availableTypes = computed(() => [...new Set([
  ...configuredVehicleTypes.value.map((type) => type.name),
  ...Object.values(entries.value).map((entry) => entry.type),
].filter(Boolean))].sort());
const typeFilters = usePersistentTypeFilters("score-public-type-filter", availableTypes);

const entryList = computed(() => {
  const list = teamRows(entries.value)
    .filter((entry) => !entry.type || typeFilters.value[entry.type] !== false);
  if (!sortKey.value) return list.sort((a, b) => a.num - b.num);

  return list.sort((a, b) => {
    if (["num", "team", "type"].includes(sortKey.value)) {
      return compareTeamRows(a, b, sortKey.value, sortOrder.value) || a.num - b.num;
    }
    const eventType = sortKey.value.slice(6);
    const event = events.value.find((item) => item.type === eventType);
    const normalize = (record) => {
      if (record?.status === "DNF" || record?.status === "DSQ") return Number.MAX_SAFE_INTEGER;
      if (record?.status === "DNS" || record?.result == null) return Number.MAX_VALUE;
      return Number(record.result);
    };
    const left = normalize(recordFor(event, a.num));
    const right = normalize(recordFor(event, b.num));
    if (left < right) return sortOrder.value === "asc" ? -1 : 1;
    if (left > right) return sortOrder.value === "asc" ? 1 : -1;
    return a.num - b.num;
  });
});

function handleSort(key) {
  if (sortKey.value === key) sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  else {
    sortKey.value = key;
    sortOrder.value = "asc";
  }
}

function sortIcon(key) {
  if (sortKey.value !== key) return "↕";
  return sortOrder.value === "asc" ? "↑" : "↓";
}
</script>

<template>
  <div class="public-score-page">
    <div v-if="unavailable" class="card state-card">
      <div class="state-icon">🔒</div>
      <h2>현재 공개되지 않은 성적표입니다</h2>
      <p>성적표 공개가 시작되면 이 페이지에서 확인할 수 있습니다.</p>
    </div>

    <div v-else-if="loadFailed" class="card state-card">
      <div class="state-icon">⚠️</div>
      <h2>성적표를 불러올 수 없습니다</h2>
      <p>잠시 후 다시 시도해주세요.</p>
      <button class="btn btn-primary" @click="loadData">다시 시도</button>
    </div>

    <div v-else class="card table-card team-table-card">
      <div class="card-header public-card-header">
        <div class="header-left">
          <h3>{{ year }}년 성적표</h3>
          <span class="count-badge">{{ entryList.length }}개 팀</span>
        </div>
        <div v-if="availableTypes.length" class="team-type-filter" data-testid="public-score-type-filter">
          <label v-for="type in availableTypes" :key="type" class="team-type-filter-label">
            <input v-model="typeFilters[type]" type="checkbox" :value="type" />
            <span class="badge" :class="'badge-type-' + getTypeColor(type)">{{ type }}</span>
          </label>
        </div>
        <span class="readonly-badge">읽기 전용</span>
      </div>
      <div class="card-body table-body team-table-body">
        <div v-if="loading" class="loading"><div class="loading-spinner"></div></div>
        <div v-else class="sticky-host team-table-sticky-host">
          <div ref="headBandRef" class="head-band team-table-head-band" data-testid="public-score-sticky-header"></div>
          <div ref="headScrollerRef" class="table-container team-table-scroll" data-testid="public-score-table-scroll">
          <table ref="tableRef" class="data-table score-table team-table">
              <thead>
                <tr>
                  <th class="col-num sortable" @click="handleSort('num')">엔트리 <span class="sort-icon">{{ sortIcon('num') }}</span></th>
                  <th class="col-team sortable" @click="handleSort('team')">학교 / 팀 <span class="sort-icon">{{ sortIcon('team') }}</span></th>
                  <th class="col-type sortable" @click="handleSort('type')">유형 <span class="sort-icon">{{ sortIcon('type') }}</span></th>
                  <th
                    v-for="event in events"
                    :key="event.type"
                    class="col-event sortable"
                    @click="handleSort('event:' + event.type)"
                  >{{ event.type }} <span class="sort-icon">{{ sortIcon('event:' + event.type) }}</span></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="entry in entryList" :key="entry.num">
                  <td class="col-num">
                    <TeamSummary :number="entry.num" :entry="entry" :color="getTypeColor(entry?.type)" />
                  </td>
                  <td class="col-team"><span class="entry-name">{{ teamLabel(entry) }}</span></td>
                  <td class="col-type"><span v-if="entry.type" class="badge" :class="'badge-type-' + getTypeColor(entry.type)">{{ entry.type }}</span></td>
                  <td v-for="event in events" :key="event.type" class="col-event">
                    <span
                      class="record-value"
                      :class="(recordFor(event, entry.num)?.status || (recordFor(event, entry.num)?.result == null ? 'dns' : '')).toLowerCase()"
                    >{{ formatResult(recordFor(event, entry.num)?.result, recordFor(event, entry.num)?.status) }}</span>
                  </td>
                </tr>
                <tr v-if="entryList.length === 0">
                  <td :colspan="3 + events.length" class="empty-state">팀 데이터가 없습니다.</td>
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
.public-score-page {
  min-height: calc(100vh - 8rem);
}

.public-card-header,
.header-left {
  display: flex;
  align-items: center;
}

.public-card-header {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 1rem;
}

.header-left {
  gap: 0.75rem;
}

.count-badge,
.readonly-badge {
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.25rem 0.625rem;
  border-radius: 999px;
}

.count-badge {
  color: #fff;
  background: var(--accent-primary);
}

.readonly-badge {
  margin-left: auto;
  color: var(--text-secondary);
  background: var(--bg-hover);
}

.table-body {
  padding: 0 !important;
  overflow: auto;
}

.sticky-host {
  position: relative;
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
}

.score-table th.sortable:hover {
  background: var(--bg-hover);
}

.sort-icon {
  display: inline-block;
  width: 1em;
  margin-left: 0.25rem;
  text-align: center;
  opacity: 0.5;
  font-size: 0.75rem;
}

.col-num,
.col-team,
.col-type,
.col-event {
  width: 1%;
  white-space: nowrap;
}

.col-num {
  position: sticky;
  left: 0;
  z-index: 1;
  text-align: left !important;
  background: var(--bg-card);
}

.score-table thead .col-num {
  z-index: 3;
}

.col-team {
  font-size: 0.875rem;
}

.col-type,
.col-event {
  text-align: center !important;
}

.record-value {
  color: var(--accent-success);
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  font-weight: 700;
}

.record-value.dnf,
.record-value.dsq {
  color: var(--accent-danger);
}

.record-value.dns {
  color: var(--text-tertiary);
  font-weight: 400;
}

.state-card {
  max-width: 32rem;
  margin: 4rem auto;
  padding: 3rem 2rem;
  text-align: center;
}

.state-icon {
  margin-bottom: 1rem;
  font-size: 2.5rem;
}

.state-card h2 {
  margin-bottom: 0.5rem;
  font-size: 1.25rem;
}

.state-card p {
  margin-bottom: 1.25rem;
  color: var(--text-secondary);
}

</style>
