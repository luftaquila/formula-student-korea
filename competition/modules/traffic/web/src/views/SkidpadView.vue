<script setup>
import { useMeasurement } from "../composables/useMeasurement";
import MeasurementControls from "../components/MeasurementControls.vue";
import { ref, computed, toRefs } from "vue";
import { useSerialStore, msToClockStr } from "../stores/serial";
import { useNotification } from "@shared/browser/useNotification.js";
import { currentCompetitionYear } from "@shared/common/competition-year.mjs";
import { site } from "@shared/browser/site.js";
import { addRecord } from "../composables/useApi";
import RecordQuickEdit from "../components/RecordQuickEdit.vue";

const { notyf } = useNotification();
const props = defineProps({ source: { type: Object, default: null }, wireless: { type: Boolean, default: false } });
const serial = props.source ?? useSerialStore();

const lapTimes = ref([]);
const lastTick = ref(null);
const lap2Time = ref(null);
const savedRecord = ref(null);
const quickEditSaveState = ref("ready");

async function onSensor({ sensor, tick, startTick }) {
  if (attemptFinalized.value) return;
  if (sensor !== 1) return;

  const prevTick = lastTick.value ?? startTick;
  if (prevTick === null) {
    lastTick.value = tick;
    activeLiveAttempt.value = liveAttempt.start();
    return;
  }

  const lapTime = tick - prevTick;
  lastTick.value = tick;

  const entry = selectedEntry.value;
  const lapNumber = lapTimes.value.length + 1;

  lapTimes.value.push({ lap: lapNumber, time: lapTime, display: msToClockStr(lapTime) });

  if (lapNumber === 2) lap2Time.value = lapTime;
  if (!eventName.value.trim() || !entry) return;

  // 랩 4: 랩 2와 합쳐서 저장
  if (lapNumber === 4 && lap2Time.value !== null && !savedRecord.value) {
    const completedAttempt = activeLiveAttempt.value;
    const totalTime = lap2Time.value + lapTime;
    const recordData = {
      time: new Date(),
      type: control.eventType,
      entry: { id: entry.id, num: entry.num, univ: entry.univ, team: entry.team },
      result: totalTime,
      detail: `${msToClockStr(lap2Time.value)} / ${msToClockStr(lapTime)}`,
    };
    const runToken = getRunToken();

    try {
      const created = await addRecord(eventName.value.trim(), recordData);
      if (runToken !== getRunToken()) return;
      captureRecord(created, runToken);
      savedRecord.value = { total: totalTime, lap2: lap2Time.value, lap4: lapTime };
      notyf.success(`스키드패드 저장: ${msToClockStr(totalTime)}`);
    } catch (e) {
      notyf.error(`기록 저장 실패: ${e.message}`);
    } finally {
      stopLiveAttempt(completedAttempt);
    }
  }
}

function clearMeasurement() {
  lapTimes.value = [];
  lastTick.value = null;
  lap2Time.value = null;
  savedRecord.value = null;
}

const control = useMeasurement({
  serial, wireless: props.wireless,
  mode: () => "skidpad",
  onSensor, clear: clearMeasurement,
  showSession(s) {
    lapTimes.value = (s.lap_times || []).map((time, i) => ({ lap: i + 1, time, display: msToClockStr(time) }));
  },
});
const {
  eventName, selectedEntry, session, recentRecord, attemptFinalized,
  resetSubmitting: resetInProgress, activeLiveAttempt,
} = toRefs(control);
const { captureRecord, getRunToken, mergeRecord, clearRecord, liveAttempt, stopLiveAttempt } = control;

const currentYear = computed(() => currentCompetitionYear());
const titleText = computed(() => `${currentYear.value} ${site.shortName} ${eventName.value.trim() || "Skidpad"}`);
const totalTime = computed(() => props.wireless
  ? (session.value?.result == null ? "—" : msToClockStr(session.value.result))
  : msToClockStr(lapTimes.value.reduce((sum, lap) => sum + lap.time, 0)));
</script>

<template>
  <div class="page-layout">
    <MeasurementControls :control="control" :serial="serial" :wireless="wireless"
      :has-measurements="serial.records.length > 0" />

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

      <div class="lap-section card">
        <div class="card-header record-header">
          <h3>💾 랩 타임</h3>
          <div v-if="recentRecord && quickEditSaveState === 'saved'" class="save-status" data-testid="quick-save-status" aria-live="polite">
            <span class="status-dot"></span>
            저장됨
          </div>
        </div>
        <div class="card-body">
          <div v-if="lapTimes.length === 0" class="empty-state">센서 통과 대기 중...</div>
          <div v-else class="lap-list">
            <div
              v-for="lap in lapTimes"
              :key="lap.lap"
              class="lap-item"
              :class="{ 'is-saved': savedRecord && (lap.lap === 2 || lap.lap === 4) }"
            >
              <span class="lap-number"
                >Lap {{ lap.lap }} <span v-if="savedRecord && (lap.lap === 2 || lap.lap === 4)">💾</span></span
              >
              <span class="lap-time">{{ lap.display }}</span>
            </div>
            <div class="total-row">
              <span class="total-label">TOTAL</span>
              <span class="total-value">{{ totalTime }}</span>
            </div>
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

      <div v-if="serial.records.length" class="sensor-section card">
        <div class="card-header"><h3>📡 센서 기록</h3></div>
        <div class="card-body">
          <div class="sensor-list">
            <span v-for="(r, i) in serial.records" :key="i" class="sensor-item">+{{ msToClockStr(r.time) }}</span>
          </div>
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

.lap-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.lap-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.75rem 1rem;
  background: var(--bg-secondary);
  border-radius: 8px;
}

.lap-item.is-saved {
  background: rgba(16, 185, 129, 0.15);
  border: 1px solid rgba(16, 185, 129, 0.3);
}

.lap-number {
  font-weight: 600;
  color: var(--text-secondary);
}

.lap-time {
  font-size: 1.125rem;
  font-family: "JetBrains Mono", monospace;
  font-weight: 700;
  color: var(--accent-success);
}

.total-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 1rem;
  margin-top: 0.5rem;
  background: rgba(94, 106, 210, 0.1);
  border-radius: 8px;
  border: 1px solid rgba(94, 106, 210, 0.2);
}

.total-label {
  font-weight: 800;
  letter-spacing: 0.1em;
  color: var(--accent-primary);
}

.total-value {
  font-size: 1.25rem;
  font-family: "JetBrains Mono", monospace;
  font-weight: 700;
  color: var(--accent-primary);
}

.sensor-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.sensor-item {
  padding: 0.375rem 0.75rem;
  background: var(--bg-secondary);
  border-radius: 6px;
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
  color: var(--text-secondary);
}
</style>
