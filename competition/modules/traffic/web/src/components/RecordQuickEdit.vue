<script setup>
import { computed, onActivated, onDeactivated, onUnmounted, reactive, ref, watch } from "vue";
import { useNotification } from "@shared/browser/useNotification.js";
import { useSSE } from "../composables/useSSE";
import { deleteRecordRow, fetchRecord, updateRecord } from "../composables/useApi";
import RecordStatusControl from "./RecordStatusControl.vue";

const props = defineProps({
  record: { type: Object, required: true },
  disabled: { type: Boolean, default: false },
  disabledMessage: { type: String, default: "" },
});
const emit = defineEmits(["update", "remove", "save-state", "finalize"]);
const { notyf } = useNotification();

const { reconnected } = useSSE();
const countsCurrent = ref(true);
const drafts = reactive({ cones: null, oc: null });
const state = reactive({
  status: null,
  result: null,
  scoreboard: 1,
  cones: 0,
  oc: 0,
});
const pending = reactive({
  status: false,
  scoreboard: false,
  cones: false,
  oc: false,
});
const saveState = ref("ready");
let savedTimer = null;
let pendingMutations = 0;
let batchFailed = false;
let disposed = false;

function normalizeCount(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function syncRecord(record, previous) {
  if (previous?.name !== record.name || previous?.rowid !== record.rowid || previous?.time !== record.time) {
    drafts.cones = drafts.oc = null;
  }
  countsCurrent.value = true;
  state.status = record?.status ?? null;
  state.result = Number.isInteger(record?.result) ? record.result : null;
  state.scoreboard = record?.scoreboard ? 1 : 0;
  state.cones = normalizeCount(record?.cones);
  state.oc = normalizeCount(record?.oc);
}

watch(() => props.record, syncRecord, { immediate: true, deep: true });

// 재접속 중에는 오래된 횟수로 증감하지 않는다. 직접 입력 중인 값은 유지한다.
const refreshCounts = watch(reconnected, async (_, __, onCleanup) => {
  const current = props.record;
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  countsCurrent.value = false;
  try {
    const rows = await fetchRecord(current.name);
    if (cancelled || props.record !== current) return;
    const row = rows.find((r) => r.rowid === current.rowid && r.time === current.time && r.num === current.num);
    if (row) emit("update", row);
    else emit("remove");
  } catch (e) {
    if (cancelled || props.record !== current) return;
    if (e.status === 404) emit("remove");
    notyf.error("저장된 기록을 다시 불러오지 못했습니다. 기록 관리에서 확인하세요.");
  }
});

onDeactivated(refreshCounts.pause);
onActivated(refreshCounts.resume);

const isStatusSaving = computed(() => pending.status || pending.scoreboard);
const recordLabel = computed(() => [
  Number.isInteger(Number(props.record?.num)) ? `#${props.record.num}` : null,
  props.record?.team || null,
  props.record?.type || null,
].filter(Boolean).join(" · "));

function setSaveState(state) {
  if (disposed) return;
  saveState.value = state;
  emit("save-state", state);
}

function markSaved() {
  clearTimeout(savedTimer);
  setSaveState("saved");
  savedTimer = setTimeout(() => setSaveState("ready"), 1600);
}

function beginMutation() {
  clearTimeout(savedTimer);
  if (pendingMutations === 0) batchFailed = false;
  pendingMutations += 1;
  setSaveState("saving");
}

function finishMutation(succeeded) {
  if (!succeeded) batchFailed = true;
  pendingMutations = Math.max(0, pendingMutations - 1);
  if (pendingMutations > 0 || disposed) return;
  if (batchFailed) setSaveState("ready");
  else markSaved();
}

function mergeResult(result) {
  if (!result) return;
  if ("status" in result) state.status = result.status ?? null;
  if ("result" in result) state.result = result.result ?? null;
  if ("scoreboard" in result) state.scoreboard = result.scoreboard ? 1 : 0;
  if ("cones" in result) state.cones = normalizeCount(result.cones);
  if ("oc" in result) state.oc = normalizeCount(result.oc);
  emit("update", result);
}

async function toggle(field) {
  if (props.disabled || isStatusSaving.value) return;
  pending[field] = true;
  beginMutation();
  let succeeded = false;
  try {
    const result = await updateRecord(props.record.name, props.record.rowid, field);
    mergeResult(result);
    succeeded = true;
  } catch (e) {
    notyf.error(`기록 수정 실패: ${e.message}`);
  } finally {
    pending[field] = false;
    finishMutation(succeeded);
  }
}

async function selectStatus(status) {
  if (props.disabled || isStatusSaving.value) return;
  pending.status = true;
  beginMutation();
  let succeeded = false;
  try {
    const result = await updateRecord(props.record.name, props.record.rowid, "status", status);
    mergeResult(result);
    // Quick edit always operates on a saved attempt. A classification change
    // finalizes it; restoring a measured row to normal must not reopen sensors.
    emit("finalize", true);
    succeeded = true;
  } catch (e) {
    notyf.error(`판정 변경 실패: ${e.message}`);
  } finally {
    pending.status = false;
    finishMutation(succeeded);
  }
}

async function cancelStatus() {
  if (props.disabled || isStatusSaving.value) return;
  pending.status = true;
  beginMutation();
  let succeeded = false;
  try {
    await deleteRecordRow(props.record.name, props.record.rowid);
    succeeded = true;
    emit("remove", { name: props.record.name, rowid: props.record.rowid });
    notyf.success("판정 기록을 삭제했습니다.");
  } catch (e) {
    notyf.error(`판정 해제 실패: ${e.message}`);
  } finally {
    pending.status = false;
    finishMutation(succeeded);
  }
}

async function saveCount(field, value, input = null) {
  if (props.disabled || pending[field]) return;
  const next = normalizeCount(value);
  const previous = state[field];
  if (input) input.value = String(next);
  if (next === previous) return;

  pending[field] = true;
  beginMutation();
  state[field] = next;
  let succeeded = false;
  try {
    const result = await updateRecord(props.record.name, props.record.rowid, field, next);
    mergeResult(result);
    succeeded = true;
  } catch (e) {
    state[field] = previous;
    if (input) input.value = String(previous);
    notyf.error(`기록 수정 실패: ${e.message}`);
  } finally {
    pending[field] = false;
    finishMutation(succeeded);
  }
}

function onCountChange(field, event) {
  saveCount(field, event.currentTarget.value, event.currentTarget);
}

onUnmounted(() => {
  disposed = true;
  clearTimeout(savedTimer);
  emit("save-state", "ready");
});
</script>

<template>
  <section
    class="quick-edit"
    :class="{ 'has-summary': !!$slots.summary }"
    data-testid="record-quick-edit"
    aria-label="기록 빠른 편집"
    :aria-busy="disabled"
  >
    <div v-if="$slots.summary" class="quick-edit-summary">
      <slot name="summary"></slot>
    </div>

    <div class="quick-edit-body">
      <div class="quick-edit-heading">
        <div>
          <strong>저장된 기록 후처리</strong>
          <span v-if="recordLabel">{{ recordLabel }}</span>
        </div>
        <span class="saved-record-badge">저장됨</span>
      </div>
      <div v-if="disabled && disabledMessage" class="quick-edit-lock" role="status">
        {{ disabledMessage }}
      </div>
      <div class="status-block">
        <span class="state-label">기록 판정</span>
        <RecordStatusControl
          :status="state.status"
          :result="state.result"
          :disabled="disabled"
          :busy="pending.status"
          allow-cancel
          @select="selectStatus"
          @cancel="cancelStatus"
        />
      </div>
      <div class="toggle-grid scoreboard-grid">
        <button
          type="button"
          class="state-button"
          :class="state.scoreboard ? 'is-success' : 'is-muted'"
          :aria-pressed="!!state.scoreboard"
          :disabled="disabled || isStatusSaving"
          data-testid="quick-scoreboard"
          @click="toggle('scoreboard')"
        >
          <span class="state-label">전광판</span>
          <strong>{{ state.scoreboard ? "표시" : "숨김" }}</strong>
          <span class="state-hint">판정과 독립적으로 전환</span>
        </button>
      </div>

      <div class="penalty-grid">
        <div class="penalty-control">
          <label for="quick-cones">콘터치</label>
          <div class="stepper">
            <button
              type="button"
              aria-label="콘터치 1 감소"
              :disabled="disabled || !countsCurrent || pending.cones || state.cones <= 0"
              @click="saveCount('cones', state.cones - 1)"
            >−</button>
            <input
              id="quick-cones"
              :value="drafts.cones ?? state.cones"
              type="number"
              min="0"
              step="1"
              inputmode="numeric"
              :disabled="disabled || pending.cones"
              data-testid="quick-cones"
              @input="drafts.cones = $event.target.value"
              @blur="drafts.cones = null"
              @change="onCountChange('cones', $event)"
              @keydown.enter="$event.currentTarget.blur()"
            />
            <button
              type="button"
              aria-label="콘터치 1 증가"
              :disabled="disabled || !countsCurrent || pending.cones"
              data-testid="quick-cones-plus"
              @click="saveCount('cones', state.cones + 1)"
            >+</button>
          </div>
        </div>

        <div class="penalty-control">
          <label for="quick-oc">코스 이탈</label>
          <div class="stepper">
            <button
              type="button"
              aria-label="코스 이탈 1 감소"
              :disabled="disabled || !countsCurrent || pending.oc || state.oc <= 0"
              @click="saveCount('oc', state.oc - 1)"
            >−</button>
            <input
              id="quick-oc"
              :value="drafts.oc ?? state.oc"
              type="number"
              min="0"
              step="1"
              inputmode="numeric"
              :disabled="disabled || pending.oc"
              data-testid="quick-oc"
              @input="drafts.oc = $event.target.value"
              @blur="drafts.oc = null"
              @change="onCountChange('oc', $event)"
              @keydown.enter="$event.currentTarget.blur()"
            />
            <button
              type="button"
              aria-label="코스 이탈 1 증가"
              :disabled="disabled || !countsCurrent || pending.oc"
              data-testid="quick-oc-plus"
              @click="saveCount('oc', state.oc + 1)"
            >+</button>
          </div>
        </div>
      </div>

    </div>
  </section>
</template>

<style scoped>
.quick-edit {
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border-color);
}

.quick-edit.has-summary {
  margin-top: 0;
  padding-top: 0;
  border-top: 0;
}

.quick-edit-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.quick-edit-body {
  margin-top: 0;
}

.quick-edit.has-summary .quick-edit-body,
.quick-edit-summary + .quick-edit-body { margin-top: 1rem; }

.quick-edit-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.85rem;
}

.quick-edit-heading > div {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.quick-edit-heading strong {
  color: var(--text-primary);
  font-size: 0.9rem;
}

.quick-edit-heading span {
  color: var(--text-tertiary);
  font-size: 0.75rem;
}

.saved-record-badge {
  flex-shrink: 0;
  padding: 0.25rem 0.55rem;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.12);
  color: var(--accent-success) !important;
  font-weight: 700;
}

.quick-edit-lock {
  margin-bottom: 0.85rem;
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.1);
  color: var(--text-secondary);
  font-size: 0.8rem;
}

.toggle-grid,
.penalty-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

.status-block {
  display: grid;
  gap: 0.55rem;
  margin-bottom: 0.75rem;
}

.scoreboard-grid { grid-template-columns: minmax(0, 1fr); }

.state-button {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
  gap: 0.2rem 0.75rem;
  min-height: 76px;
  padding: 0.8rem 1rem;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.state-button strong {
  grid-row: 1 / span 2;
  grid-column: 2;
  font-size: 1.1rem;
}

.state-button.is-success {
  border-color: rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.1);
}

.state-button.is-success strong { color: var(--accent-success); }
.state-button.is-danger {
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.1);
}
.state-button.is-danger strong { color: var(--accent-danger); }
.state-button.is-muted strong { color: var(--text-tertiary); }
.state-button:disabled { cursor: not-allowed; opacity: 0.58; }

.state-label {
  font-size: 0.82rem;
  font-weight: 650;
}

.state-hint {
  font-size: 0.72rem;
  color: var(--text-tertiary);
}

.penalty-grid {
  margin-top: 0.9rem;
}

.penalty-control {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.8rem 1rem;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-secondary);
}

.penalty-control label {
  font-size: 0.86rem;
  font-weight: 650;
}

.stepper {
  display: grid;
  grid-template-columns: 40px 58px 40px;
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-input);
}

.stepper button,
.stepper input {
  height: 40px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
}

.stepper button {
  font-size: 1.25rem;
  cursor: pointer;
}

.stepper button:hover:not(:disabled) { background: rgba(94, 106, 210, 0.12); }
.stepper button:disabled { opacity: 0.35; cursor: not-allowed; }
.stepper input {
  min-width: 0;
  border-right: 1px solid var(--border-color);
  border-left: 1px solid var(--border-color);
  text-align: center;
  font-family: "JetBrains Mono", monospace;
  font-weight: 700;
  appearance: textfield;
}
.stepper input::-webkit-inner-spin-button,
.stepper input::-webkit-outer-spin-button { margin: 0; appearance: none; }
.stepper input:focus { outline: 2px solid var(--border-focus); outline-offset: -2px; }

@media (max-width: 720px) {
  .toggle-grid,
  .penalty-grid { grid-template-columns: 1fr; }
  .penalty-control { flex-wrap: wrap; }
  .stepper { margin-left: auto; }
}
</style>
