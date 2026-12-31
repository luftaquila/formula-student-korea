<script setup>
import { ref } from "vue";
import { useNotification } from "@shared/browser/useNotification.js";
import { addRecord, deleteRecordRow, updateRecord } from "../composables/useApi";
import RecordStatusControl from "./RecordStatusControl.vue";

const props = defineProps({
  eventName: { type: String, default: "" },
  entry: { type: Object, default: null },
  eventType: { type: String, required: true },
  wireless: { type: Boolean, default: false },
  source: { type: Object, required: true },
  record: { type: Object, default: null },
  attempt: { type: Object, default: null },
  runKey: { type: Number, default: 0 },
  disabled: { type: Boolean, default: false },
});
const emit = defineEmits(["creating", "record", "update", "remove", "finalize"]);
const { notyf } = useNotification();
const busy = ref(false);

async function selectStatus(status) {
  if (busy.value || props.disabled) return;
  if (!props.eventName.trim() || !props.entry) {
    notyf.error("이벤트 이름과 팀을 선택하세요.");
    return;
  }
  const attempt = props.attempt;
  const runKey = props.runKey;
  const creating = !props.record && !props.wireless;
  busy.value = true;
  try {
    if (props.record) {
      const patch = await updateRecord(props.record.name, props.record.rowid, "status", status);
      emit("update", patch, runKey);
    } else if (props.wireless) {
      const created = await props.source.setStatus(status);
      emit("record", created, runKey);
    } else {
      const request = addRecord(props.eventName.trim(), {
        time: new Date(),
        type: props.eventType,
        entry: {
          id: props.entry.id,
          num: props.entry.num,
          univ: props.entry.univ,
          team: props.entry.team,
        },
        result: null,
        status,
      });
      emit("creating", request);
      emit("record", await request, runKey);
    }
    // A measured attempt stays finalized even when its special status is
    // restored to normal. Starting another attempt requires an explicit reset.
    emit("finalize", status != null || props.record?.result != null, attempt, runKey);
    notyf.success(status ? `${status} 판정을 저장했습니다.` : "판정을 해제했습니다.");
  } catch (e) {
    if (creating && (!e.status || e.status >= 500)) {
      // 응답이 유실돼도 서버에는 판정이 저장됐을 수 있다.
      emit("finalize", true, attempt, runKey);
      notyf.error("판정 저장 여부를 확인할 수 없습니다. 기록 관리에서 확인하세요.");
      return;
    }
    notyf.error(`판정 저장 실패: ${e.message}`);
  } finally {
    busy.value = false;
  }
}

async function cancelStatus() {
  if (!props.record || busy.value || props.disabled) return;
  const runKey = props.runKey;
  busy.value = true;
  try {
    await deleteRecordRow(props.record.name, props.record.rowid);
    emit("remove", { name: props.record.name, rowid: props.record.rowid }, runKey);
    emit("finalize", false, null, runKey);
    notyf.success("판정 기록을 삭제했습니다.");
  } catch (e) {
    notyf.error(`판정 해제 실패: ${e.message}`);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="event-status-panel">
    <label>기록 판정</label>
    <RecordStatusControl
      :status="record?.status ?? null"
      :result="record?.result ?? null"
      :disabled="disabled || !eventName.trim() || !entry"
      :busy="busy"
      allow-cancel
      @select="selectStatus"
      @cancel="cancelStatus"
    />
  </div>
</template>

<style scoped>
.event-status-panel {
  display: grid;
  gap: 0.5rem;
  margin-top: 0.9rem;
}

.event-status-panel label {
  color: var(--text-secondary);
  font-size: 0.82rem;
  font-weight: 700;
}
</style>
