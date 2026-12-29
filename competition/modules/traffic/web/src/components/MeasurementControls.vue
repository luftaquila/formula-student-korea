<script setup>
import { toRefs } from "vue";
import EventNameField from "./EventNameField.vue";
import EventStatusPanel from "./EventStatusPanel.vue";

const props = defineProps({
  serial: { type: Object, required: true },
  control: { type: Object, required: true },
  wireless: Boolean,
  hasMeasurements: Boolean,
});
const {
  eventName, eventType, selectedTeam, entries, selectedEntry, recentRecord, activeLiveAttempt,
  measurementRunKey, isLocked, isController, lightReady, resetSubmitting, starting, selectionMatches,
} = toRefs(props.control);
const {
  handleGreen, handleStop, handleReset, handleStatusRecord, handleStatusUpdate, handleStatusRemove, handleStatusFinalize,
} = props.control;
</script>

<template>
    <aside class="sidebar">
      <!-- 컨트롤러 연결 카드 (무선 모드에선 숨김 — 마스터 연결은 무선 설정 탭) -->
      <div v-if="!wireless" class="card">
        <div class="card-header">
          <h3>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="header-icon">
              <rect x="2" y="7" width="20" height="14" rx="2" />
              <path d="M12 3v4M8 7V5M16 7V5" />
            </svg>
            컨트롤러
          </h3>
        </div>
        <div class="card-body">
          <button
            class="btn btn-block"
            :class="serial.connected && !serial.manualMode ? 'btn-success' : 'btn-danger'"
            :disabled="serial.connected"
            @click="serial.connect()"
          >
            {{ serial.connected && !serial.manualMode ? "연결됨" : "컨트롤러 연결" }}
          </button>
          <button
            class="btn btn-block mt-1"
            :class="serial.manualMode ? 'btn-success' : 'btn-ghost'"
            :disabled="serial.connected && !serial.manualMode"
            @click="serial.manualMode ? serial.disableManualMode() : serial.enableManualMode()"
            data-testid="manual-mode-toggle"
          >
            {{ serial.manualMode ? "매뉴얼 모드 ON" : "매뉴얼 모드" }}
          </button>
        </div>
      </div>

      <!-- 신호등 제어 카드 -->
      <div class="card">
        <div class="card-header">
          <h3>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="header-icon">
              <rect x="6" y="2" width="12" height="20" rx="2" />
              <circle cx="12" cy="8" r="2" />
              <circle cx="12" cy="16" r="2" />
            </svg>
            {{ wireless ? "계측 제어" : "신호등 제어" }}
          </h3>
        </div>
        <div class="card-body">
          <!-- 경기 제어권(lease): 보유자만 제어. 비-브리지 PC도 제어권을 잡아 네트워크 제어 가능. -->
          <div v-if="wireless" class="lease-row">
            <button v-if="!serial.controller" class="btn btn-block btn-ghost" @click="serial.claimLease()">제어</button>
            <button v-else-if="isController" class="btn btn-block btn-success" @click="serial.releaseLease()">제어 해제</button>
            <div v-else class="lease-locked">
              🔒 {{ serial.controller }} 제어 중
              <button class="btn btn-ghost lease-take" @click="serial.takeoverLease()">가로채기</button>
            </div>
          </div>
          <div class="btn-group">
            <button class="btn btn-success" :disabled="!lightReady || isLocked" @click="handleGreen">
              {{ wireless ? "시작" : "녹색등" }}
            </button>
            <button
              class="btn btn-ghost"
              :disabled="!lightReady || serial.lightColor === 'grey'"
              v-if="!wireless"
              @click="serial.sendOff()"
            >
              OFF
            </button>
            <button
              class="btn btn-danger"
              :disabled="!lightReady || (!starting && serial.lightColor === 'red')"
              @click="handleStop"
            >
              {{ wireless ? "중단" : "적색등" }}
            </button>
          </div>
        </div>
      </div>

      <!-- 경기 설정 카드 -->
      <div class="card">
        <div class="card-header">
          <h3>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="header-icon">
              <circle cx="12" cy="12" r="3" />
              <path
                d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"
              />
            </svg>
            경기 설정
          </h3>
        </div>
        <div class="card-body">
          <div class="form-group">
            <label class="form-label">이벤트 이름</label>
            <EventNameField v-model="eventName" :disabled="isLocked || !isController" />
          </div>
          <div class="form-group">
            <label class="form-label">참가팀</label>
            <select v-model="selectedTeam" class="form-input" data-testid="event-team" :disabled="isLocked || !isController">
              <option :value="null">팀 선택</option>
              <option v-for="entry in entries" :key="entry.num" :value="entry.num">
                {{ entry.num }} {{ entry.univ }} {{ entry.team }}
              </option>
            </select>
          </div>
          <slot />
          <EventStatusPanel
            :event-name="eventName"
            :entry="selectedEntry"
            :event-type="eventType"
            :wireless="wireless"
            :source="serial"
            :record="recentRecord"
            :attempt="activeLiveAttempt"
            :run-key="measurementRunKey"
            :disabled="!isController || resetSubmitting || starting || !selectionMatches"
            @record="handleStatusRecord"
            @update="handleStatusUpdate"
            @remove="handleStatusRemove"
            @finalize="handleStatusFinalize"
          />
          <button
            class="btn btn-warning btn-block mt-1"
            :disabled="!isController || resetSubmitting || (!hasMeasurements && !serial.green.active && !recentRecord)"
            @click="handleReset"
          >
            {{ resetSubmitting ? "초기화 요청 중…" : "초기화" }}
          </button>
        </div>
      </div>
    </aside>
</template>

<style scoped>
@import "../assets/styles/event-view.css";

.lease-row {
  margin-bottom: 0.75rem;
}
.lease-locked {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 0.75rem;
  padding: 0.5rem 0.75rem;
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-tertiary);
  font-size: 0.875rem;
}
.lease-take {
  padding: 0.4rem 0.85rem;
  font-size: 0.8125rem;
}
</style>
