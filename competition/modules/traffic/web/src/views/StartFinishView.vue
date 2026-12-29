<script setup>
import { useMeasurement } from "../composables/useMeasurement";
import MeasurementControls from "../components/MeasurementControls.vue";
// 출발·도착 센서를 사용하는 가속과 오토크로스의 공통 화면.
// source 미지정 시 유선(serial) store. 무선 모드에선 wireless store의 facade가 주입됨.
import { ref, computed, toRefs } from "vue";
import { useSerialStore, msToClockStr } from "../stores/serial";
import { useNotification } from "@shared/browser/useNotification.js";
import { currentCompetitionYear } from "@shared/common/competition-year.mjs";
import { site } from "@shared/browser/site.js";
import { addRecord } from "../composables/useApi";
import RecordQuickEdit from "../components/RecordQuickEdit.vue";

const { notyf } = useNotification();
const props = defineProps({
  source: { type: Object, default: null },
  wireless: { type: Boolean, default: false },
  config: { type: Object, required: true }, // { mode, defaultTitle }
});
const serial = props.source ?? useSerialStore();

const startRecord = ref(null);
const savedRecord = ref(null);
const displayRecord = ref(null);
const quickEditSaveState = ref("ready");

async function onSensor({ sensor, tick }) {
  if (attemptFinalized.value) return;

  if (sensor === 1) {
    if (!startRecord.value) {
      startRecord.value = { tick };
      activeLiveAttempt.value = liveAttempt.start();
    }
  } else if (sensor === 2 && startRecord.value) {
    // 이미 기록이 있으면 무시 (세션당 1회만)
    if (displayRecord.value) return;

    const result = tick - startRecord.value.tick;
    const entry = selectedEntry.value;

    displayRecord.value = { result, time: msToClockStr(result) };
    const completedAttempt = activeLiveAttempt.value;

    // 자동 저장 조건: 이벤트 이름과 참가팀 모두 선택된 경우
    if (!eventName.value.trim() || !entry) {
      stopLiveAttempt(completedAttempt);
      return;
    }
    const recordData = {
      time: new Date(),
      type: control.eventType,
      entry: { id: entry.id, num: entry.num, univ: entry.univ, team: entry.team },
      result,
    };
    const runToken = getRunToken();

    try {
      const created = await addRecord(eventName.value.trim(), recordData);
      if (runToken !== getRunToken()) return;
      captureRecord(created, runToken);
      savedRecord.value = { result, time: msToClockStr(result) };
      notyf.success(`기록 저장: ${msToClockStr(result)}`);
    } catch (e) {
      notyf.error(`기록 저장 실패: ${e.message}`);
    } finally {
      stopLiveAttempt(completedAttempt);
    }
  }
}

function clearMeasurement() {
  startRecord.value = null;
  savedRecord.value = null;
  displayRecord.value = null;
}

const control = useMeasurement({
  serial, wireless: props.wireless,
  mode: () => props.config.mode,
  onSensor, clear: clearMeasurement,
  showSession(s) {
    displayRecord.value = s.result == null ? null : { result: s.result, time: msToClockStr(s.result) };
  },
});
const {
  eventName, selectedEntry, session, recentRecord, attemptFinalized,
  resetSubmitting: resetInProgress, activeLiveAttempt,
} = toRefs(control);
const { captureRecord, getRunToken, mergeRecord, clearRecord, liveAttempt, stopLiveAttempt } = control;

const currentYear = computed(() => currentCompetitionYear());
const titleText = computed(() => `${currentYear.value} ${site.shortName} ${eventName.value.trim() || props.config.defaultTitle}`);
const startRecords = computed(() => serial.records.filter((r) => r.sensor === 1));
const endRecords = computed(() => serial.records.filter((r) => r.sensor === 2));
const recordResultDisplay = computed(() => {
  if (recentRecord.value?.status) return recentRecord.value.status;
  if (displayRecord.value?.time) return displayRecord.value.time;
  const result = recentRecord.value?.result;
  if (result == null || result === "") return "—";
  const milliseconds = Number(result);
  if (!Number.isFinite(milliseconds)) return "—";
  return msToClockStr(milliseconds);
});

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
          <div class="btn-group">
            <button class="btn btn-primary" data-testid="manual-sensor-1" @click="serial.manualSensor(1)">센서 1 (출발선)</button>
            <button class="btn btn-primary" data-testid="manual-sensor-2" @click="serial.manualSensor(2)">센서 2 (도착선)</button>
          </div>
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

      <div class="records-section">
        <div class="record-card card">
          <div class="card-header"><h3>🚀 출발점 (센서 1)</h3></div>
          <div class="card-body">
            <div v-if="startRecords.length" class="record-list">
              <div v-for="(r, i) in startRecords" :key="i" class="record-item">+{{ msToClockStr(r.time) }}</div>
            </div>
            <div v-else class="empty-state">대기 중...</div>
          </div>
        </div>

        <div class="record-card card">
          <div class="card-header"><h3>🏁 도착점 (센서 2)</h3></div>
          <div class="card-body">
            <div v-if="endRecords.length" class="record-list">
              <div v-for="(r, i) in endRecords" :key="i" class="record-item">+{{ msToClockStr(r.time) }}</div>
            </div>
            <div v-else class="empty-state">대기 중...</div>
          </div>
        </div>
      </div>

      <div v-if="displayRecord || recentRecord" class="saved-section card">
        <div class="card-header record-header">
          <h3>🏁 측정 기록</h3>
          <div v-if="recentRecord && quickEditSaveState === 'saved'" class="save-status" data-testid="quick-save-status" aria-live="polite">
            <span class="status-dot"></span>
            저장됨
          </div>
        </div>
        <div class="card-body">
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
          >
            <template #summary>
              <div class="saved-item is-saved">
                {{ recordResultDisplay }}
                <span class="save-badge">💾</span>
              </div>
            </template>
          </RecordQuickEdit>
          <div v-else class="saved-item" :class="{ 'is-saved': savedRecord }">
            {{ recordResultDisplay }}
            <span v-if="savedRecord" class="save-badge">💾</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
@import "../assets/styles/event-view.css";

.btn-primary {
  background: var(--accent-primary);
  color: white;
}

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

.records-section {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1.5rem;
}

.record-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.record-item {
  padding: 0.5rem 1rem;
  background: var(--bg-secondary);
  border-radius: 8px;
  font-family: "JetBrains Mono", monospace;
  font-size: 1.125rem;
  font-weight: 600;
  text-align: center;
}

.saved-item {
  width: 100%;
  box-sizing: border-box;
  padding: 0.75rem 1rem;
  background: var(--bg-secondary);
  border-radius: 8px;
  font-family: "JetBrains Mono", monospace;
  font-size: 1.5rem;
  font-weight: 700;
  text-align: center;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
}

.saved-item.is-saved {
  background: rgba(16, 185, 129, 0.15);
  border: 1px solid rgba(16, 185, 129, 0.3);
  color: var(--accent-success);
}

.save-badge {
  font-size: 1rem;
}

@media (max-width: 1024px) {
  .records-section {
    grid-template-columns: 1fr;
  }
}
</style>
