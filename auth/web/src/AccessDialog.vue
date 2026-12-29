<script setup>
import { ref } from "vue";

const props = defineProps({
  dialog: { type: Object, required: true },
  controls: { type: Array, required: true },
});
defineEmits(["close", "save"]);
const selectedGrants = ref(new Set(props.dialog.common));

function accessLevel(control) {
  if (selectedGrants.value.has(control.manage.key)) return "manage";
  if (selectedGrants.value.has(control.operate.key)) return "operate";
  return "none";
}

function setAccessLevel(control, level) {
  const next = new Set(selectedGrants.value);
  next.delete(control.operate.key);
  next.delete(control.manage.key);
  if (level === "operate") next.add(control.operate.key);
  if (level === "manage") next.add(control.manage.key);
  selectedGrants.value = next;
}

function toggleAccess(control, checked) {
  const next = new Set(selectedGrants.value);
  if (checked) next.add(control.permission);
  else next.delete(control.permission);
  selectedGrants.value = next;
}
</script>

<template>
  <div class="access-overlay" @click.self="$emit('close')">
    <section class="access-dialog card" role="dialog" aria-modal="true" aria-label="서비스 권한 편집">
      <div class="card-header access-dialog-header">
        <div class="access-dialog-title">
          <h3>서비스 권한</h3>
          <span v-if="dialog.single" class="access-dialog-target">{{ dialog.single.email }}</span>
          <span v-else class="access-dialog-target">Official {{ dialog.targets.length }}명 일괄 설정</span>
        </div>
        <button class="btn btn-sm btn-ghost" @click="$emit('close')">닫기</button>
      </div>
      <div v-if="!dialog.single" class="access-bulk-summary">
        <ul class="access-target-list">
          <li v-for="target in dialog.targets" :key="target.id">{{ target.email }}</li>
        </ul>
        <p v-if="dialog.skipped > 0" class="access-note">Official이 아닌 {{ dialog.skipped }}명은 제외되었습니다.</p>
        <p v-if="dialog.differ" class="access-note access-note-warning">
          선택한 계정의 권한이 서로 다릅니다. 공통 권한만 표시되며, 저장하면 모든 계정의 권한이 이 설정으로 바뀝니다.
        </p>
      </div>
      <div class="access-list">
        <div
          v-for="control in controls"
          :key="control.key"
          class="access-option"
          :data-access-key="control.key"
        >
          <div class="access-option-copy">
            <strong>{{ control.label }}</strong>
            <template v-if="control.type === 'tiered'">
              <small><b>운영</b> {{ control.operate.description }}</small>
              <small><b>관리</b> {{ control.manage.description }}</small>
            </template>
            <small v-else>{{ control.description }}</small>
          </div>
          <select
            v-if="control.type === 'tiered'"
            class="access-level-select"
            :aria-label="`${control.label} 권한`"
            :value="accessLevel(control)"
            :disabled="dialog.saving"
            @change="setAccessLevel(control, $event.target.value)"
          >
            <option value="none">없음</option>
            <option value="operate">운영</option>
            <option value="manage">관리</option>
          </select>
          <label v-else class="access-toggle">
            <input
              type="checkbox"
              :aria-label="`${control.label} 허용`"
              :checked="selectedGrants.has(control.permission)"
              :disabled="dialog.saving"
              @change="toggleAccess(control, $event.target.checked)"
            />
            <span>허용</span>
          </label>
        </div>
      </div>
      <div class="access-actions">
        <button class="btn btn-ghost" @click="$emit('close')">취소</button>
        <button class="btn btn-primary" :disabled="dialog.saving" @click="$emit('save', [...selectedGrants])">저장</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.access-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgba(0, 0, 0, 0.65);
}

.access-dialog {
  width: min(1000px, 96vw);
  max-height: 90vh;
  overflow: auto;
}

/* Header: title + target on the left, close button pinned right. The base h3 is a
   flex row, so the target must sit beside it explicitly instead of wrapping under. */
.access-dialog-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.access-dialog-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.25rem 0.75rem;
  min-width: 0;
}

.access-dialog-target {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.access-bulk-summary {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.75rem 1rem 0;
}

.access-target-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.access-target-list li {
  padding: 0.125rem 0.5rem;
  border-radius: 6px;
  background: var(--bg-hover);
  font-size: 0.75rem;
  color: var(--text-secondary);
}

.access-note {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.access-note-warning {
  color: var(--accent-warning);
}

.access-list {
  padding: 1rem;
}

.access-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 1rem;
  padding: 0.75rem 0;
  border-bottom: 1px solid var(--border-color);
}

.access-option-copy strong,
.access-option-copy small { display: block; }
.access-option-copy small { margin-top: 0.25rem; color: var(--text-tertiary); }
.access-option-copy small b { color: var(--text-secondary); }

.access-level-select {
  min-width: 7rem;
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: var(--bg-input);
  color: var(--text-primary);
}

.access-toggle {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  cursor: pointer;
}

.access-toggle input[type="checkbox"] {
  flex: 0 0 auto;
  width: 1rem;
  height: 1rem;
  margin: 0;
}

.access-actions { display: flex; justify-content: flex-end; gap: 0.5rem; padding: 1rem; }

@media (max-width: 720px) {
  .access-option { grid-template-columns: 1fr; gap: 0.6rem; }
  .access-level-select { width: 100%; }
}
</style>
