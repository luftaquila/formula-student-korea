<script setup>
import { useMeasurement } from "../composables/useMeasurement";
import MeasurementControls from "../components/MeasurementControls.vue";
import { ref, computed, toRefs, watch } from "vue";
import { useSerialStore, msToClockStr } from "../stores/serial";
import { useNotification } from "@shared/browser/useNotification.js";
import { currentCompetitionYear } from "@shared/common/competition-year.mjs";
import { site } from "@shared/browser/site.js";
import { formatEnduranceDetail, enduranceTotal } from "@lib/event-timing.mjs";
import { addRecord, updateRecord } from "../composables/useApi";
import RecordQuickEdit from "../components/RecordQuickEdit.vue";

const { notyf } = useNotification();
const props = defineProps({ source: { type: Object, default: null }, wireless: { type: Boolean, default: false } });
const serial = props.source ?? useSerialStore();

const targetLaps = ref(null); // 미리 정해진 목표 랩 수(표시용, 클라 로컬). 0/빈값=미설정.
const lapTimes = ref([]);
const lastTick = ref(null);
const quickEditSaveState = ref("ready");

// 유선: 랩을 기록 1건에 이어붙인다. 첫 랩 INSERT 시 받은 테이블명/rowid를 보관해 이후 랩마다 UPDATE.
const recordName = ref(null);
const recordRowid = ref(null);
const recordId = ref(null);
// 저장 직렬화: 빠른 연속 랩이 INSERT를 중복 생성하지 않도록 순차 실행(첫 INSERT 완료 후 UPDATE).
let persistChain = Promise.resolve();

function clearRun() {
  lapTimes.value = [];
  lastTick.value = null;
  recordName.value = null;
  recordRowid.value = null;
  recordId.value = null;
  persistChain = Promise.resolve();
}

// 유선 저장: 현재까지의 전체 랩으로 result(총합)·detail(랩 목록)을 갱신. 첫 호출 INSERT, 이후 UPDATE.
async function persistLap(entry, runToken) {
  if (runToken !== getRunToken()) return;
  const lapsMs = lapTimes.value.map((l) => l.time);
  const total = enduranceTotal(lapsMs);
  const detail = formatEnduranceDetail(lapsMs);
  try {
    if (recordRowid.value == null) {
      const { name, record } = await addRecord(eventName.value.trim(), {
        time: new Date(),
        type: control.eventType,
        entry: { id: entry.id, num: entry.num, univ: entry.univ, team: entry.team },
        result: total,
        detail,
      });
      if (runToken !== getRunToken()) return;
      recordName.value = name;
      recordRowid.value = record.rowid;
      recordId.value = record.recordId;
      captureRecord({ name, record }, runToken);
    } else {
      const name = recordName.value;
      const row = recordRowid.value;
      const id = recordId.value;
      await updateRecord(name, row, "result", total, id);
      await updateRecord(name, row, "detail", detail, id);
    }
  } catch (e) {
    notyf.error(`기록 저장 실패: ${e.message}`);
  }
}

function onSensor({ sensor, tick, startTick }) {
  if (attemptFinalized.value) return;
  if (sensor !== 1) return;

  const prevTick = lastTick.value ?? startTick;
  if (prevTick === null) {
    lastTick.value = tick; // 첫 통과 = 출발선(t0)
    return;
  }

  const lap = tick - prevTick;
  lastTick.value = tick;
  if (lap < 0) return; // 음수/역순 가드

  lapTimes.value.push({ lap: lapTimes.value.length + 1, time: lap, display: msToClockStr(lap) });

  // 유선: 이벤트명+팀이 선택된 경우에만 저장. 미선택이면 표시만(테스트 모드).
  const entry = selectedEntry.value;
  if (!eventName.value.trim() || !entry) return;
  const runToken = getRunToken();
  persistChain = persistChain.then(() => persistLap(entry, runToken));
}

const control = useMeasurement({
  serial, wireless: props.wireless,
  mode: () => "endurance",
  onSensor, clear: clearRun,
  showSession(s) {
    lapTimes.value = (s.lap_times || []).map((time, i) => ({ lap: i + 1, time, display: msToClockStr(time) }));
  },
});
const {
  eventName, selectedEntry, session, recentRecord, attemptFinalized,
  resetSubmitting: resetInProgress,
} = toRefs(control);
const { captureRecord, getRunToken, mergeRecord, clearRecord } = control;

const currentYear = computed(() => currentCompetitionYear());
const titleText = computed(() => `${currentYear.value} ${site.shortName} ${eventName.value.trim() || "Endurance"}`);
// 통계
const lapMsList = computed(() => lapTimes.value.map((l) => l.time));
const lapCount = computed(() => lapMsList.value.length);
const totalMs = computed(() => props.wireless ? session.value?.result ?? 0 : enduranceTotal(lapMsList.value));
const totalDisplay = computed(() => msToClockStr(totalMs.value));
// 내구는 첫 랩부터 저장 행을 만든 뒤 같은 행에 후속 랩을 누적한다. 따라서 저장 행의
// 존재만으로 런을 종료하지 않고, 복구한 행에 명시적 특수 상태가 있을 때만 센서 수신을 막는다.
watch(() => recentRecord.value?.status, (status) => {
  if (status != null) attemptFinalized.value = true;
});
const bestLapMs = computed(() => (lapMsList.value.length ? Math.min(...lapMsList.value) : null));
const lastLapMs = computed(() => (lapMsList.value.length ? lapMsList.value[lapMsList.value.length - 1] : null));
const avgLapMs = computed(() => (lapMsList.value.length ? Math.round(totalMs.value / lapMsList.value.length) : null));
const fmt = (ms) => (ms == null ? "—" : msToClockStr(ms));
const targetReached = computed(() => targetLaps.value > 0 && lapCount.value >= targetLaps.value);
const lapProgress = computed(() => (targetLaps.value > 0 ? `${lapCount.value} / ${targetLaps.value}` : String(lapCount.value)));
// 최고 랩과의 차이(초). 최고 랩 행은 표시 안 함.
function deltaStr(ms) {
  if (bestLapMs.value == null || ms <= bestLapMs.value) return "";
  return `+${((ms - bestLapMs.value) / 1000).toFixed(3)}`;
}

</script>

<template>
  <div class="page-layout">
    <MeasurementControls :control="control" :serial="serial" :wireless="wireless"
      :has-measurements="lapTimes.length > 0">
      <div class="form-group">
        <label class="form-label">목표 랩 수</label>
        <input v-model.number="targetLaps" type="number" min="0" class="form-input" placeholder="예: 22" />
      </div>
    </MeasurementControls>

    <section class="content">
      <div class="monitor-header">
        <h2 class="event-title">{{ titleText }}</h2>
      </div>

      <div class="timer-section card">
        <div class="timer-display">
          <span class="traffic-light" :class="serial.lightColor"></span>
          <span class="clock">{{ serial.clockDisplay }}</span>
          <span v-if="wireless && session?.verification === 'pending'" role="status">기록 확인 중</span>
        </div>
      </div>

      <div v-if="serial.manualMode && serial.green.active" class="manual-sensors card">
        <div class="card-body">
          <button class="btn btn-primary btn-block" data-testid="manual-sensor-1" @click="serial.manualSensor(1)">센서 1 (랩 통과)</button>
        </div>
      </div>

      <div class="team-card card">
        <div class="card-header">
          <h3 v-if="selectedEntry">
            <span class="team-badge">#{{ selectedEntry.num }}</span>
            {{ selectedEntry.univ }} {{ selectedEntry.team }}
          </h3>
          <h3 v-else class="team-placeholder">팀을 선택하세요</h3>
        </div>
      </div>

      <!-- 통계 패널 -->
      <div class="stats-grid">
        <div class="stat card" :class="{ done: targetReached }">
          <span class="stat-label">랩</span>
          <span class="stat-value">{{ lapProgress }}</span>
        </div>
        <div class="stat card">
          <span class="stat-label">최고 랩</span>
          <span class="stat-value">{{ fmt(bestLapMs) }}</span>
        </div>
        <div class="stat card">
          <span class="stat-label">평균 랩</span>
          <span class="stat-value">{{ fmt(avgLapMs) }}</span>
        </div>
        <div class="stat card">
          <span class="stat-label">직전 랩</span>
          <span class="stat-value">{{ fmt(lastLapMs) }}</span>
        </div>
        <div class="stat card">
          <span class="stat-label">총 시간</span>
          <span class="stat-value">{{ totalDisplay }}</span>
        </div>
      </div>

      <!-- 조밀 표(전체 랩) -->
      <div class="lap-section card">
        <div class="card-header record-header">
          <h3>🏁 랩 기록</h3>
          <div v-if="recentRecord && quickEditSaveState === 'saved'" class="save-status" data-testid="quick-save-status" aria-live="polite">
            <span class="status-dot"></span>
            저장됨
          </div>
        </div>
        <div class="card-body">
          <div v-if="lapTimes.length === 0" class="empty-state">센서 통과 대기 중...</div>
          <div v-else class="lap-table-wrap">
            <table class="lap-table">
              <thead>
                <tr>
                  <th class="col-lap">랩</th>
                  <th class="col-time">랩타임</th>
                  <th class="col-delta">+최고</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in lapTimes" :key="l.lap" :class="{ 'is-best': l.time === bestLapMs }">
                  <td class="col-lap">{{ l.lap }}</td>
                  <td class="col-time">{{ l.display }}</td>
                  <td class="col-delta">
                    <span v-if="l.time === bestLapMs" class="best-badge">BEST</span>
                    <span v-else class="delta">{{ deltaStr(l.time) }}</span>
                  </td>
                </tr>
              </tbody>
              <tfoot>
                <tr class="total-row">
                  <td class="col-lap">TOTAL</td>
                  <td class="col-time">{{ totalDisplay }}</td>
                  <td class="col-delta"></td>
                </tr>
              </tfoot>
            </table>
          </div>
          <RecordQuickEdit
            :key="recentRecord?.recordId"
            v-if="recentRecord"
            :record="recentRecord"
            :disabled="resetInProgress"
            :disabled-message="resetInProgress ? '초기화 처리 중입니다.' : ''"
            @update="mergeRecord"
            @remove="clearRecord(); attemptFinalized = false"
            @finalize="attemptFinalized = $event"
            @save-state="quickEditSaveState = $event"
          />
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
@import "../assets/styles/event-view.css";

.team-card {
  text-align: center;
}
.team-card .card-header {
  border-bottom: none;
}
.team-card .card-header h3 {
  font-size: 1.25rem;
  justify-content: center;
}
.team-badge {
  font-weight: 700;
  font-family: "JetBrains Mono", monospace;
  color: var(--text-primary);
}
.team-placeholder {
  color: var(--text-tertiary);
  font-weight: 400;
}

/* 통계 패널 */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}
.stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.25rem;
  padding: 0.875rem 0.5rem;
}
.stat-label {
  font-size: 0.75rem;
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--text-tertiary);
}
.stat-value {
  font-family: "JetBrains Mono", monospace;
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--text-primary);
}
.stat.done {
  border: 1px solid rgba(16, 185, 129, 0.5);
  background: rgba(16, 185, 129, 0.1);
}
.stat.done .stat-value {
  color: var(--accent-success);
}

/* 조밀 표 */
.lap-table-wrap {
  max-height: 420px;
  overflow-y: auto;
}
.lap-table {
  width: 100%;
  border-collapse: collapse;
  font-family: "JetBrains Mono", monospace;
}
.lap-table th {
  position: sticky;
  top: 0;
  background: var(--bg-card);
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-tertiary);
  text-align: left;
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--border-color, rgba(255, 255, 255, 0.08));
}
.lap-table td {
  padding: 0.4rem 0.75rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}
.lap-table .col-lap {
  width: 4rem;
  color: var(--text-secondary);
  font-weight: 600;
}
.lap-table .col-time {
  font-weight: 700;
  color: var(--text-primary);
}
.lap-table .col-delta {
  width: 6rem;
  text-align: right;
}
.lap-table tr.is-best .col-time {
  color: var(--accent-success);
}
.best-badge {
  font-size: 0.6875rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--accent-success);
}
.delta {
  font-size: 0.8125rem;
  color: var(--text-tertiary);
}
.lap-table tfoot .total-row td {
  border-top: 1px solid rgba(94, 106, 210, 0.3);
  border-bottom: none;
  font-weight: 800;
  color: var(--accent-primary);
  position: sticky;
  bottom: 0;
  background: var(--bg-card);
}
</style>
