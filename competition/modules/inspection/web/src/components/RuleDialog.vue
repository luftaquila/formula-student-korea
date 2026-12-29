<script setup>
import { ref, toRef } from "vue";
import { useNotification } from "@shared/browser/useNotification.js";
import { ruleDocumentLabel } from "../utils/rule-text.js";
import { useRuleSearch } from "../composables/useRuleSearch.js";
import { searchSheetRules, updateSheetRuleRefs } from "../api.js";

const props = defineProps({ year: { type: Number, required: true }, disabled: Boolean });
const emit = defineEmits(["change"]);
const ruleDialog = ref(null);
const { success, error } = useNotification();
const {
  item, ruleDocument, ruleQuery, ruleResults, selectedRuleKeys, ruleSearching, saving,
  runRuleSearch, open, close, saveRuleStatus,
} = useRuleSearch(toRef(props, "year"), {
  search: searchSheetRules,
  update: updateSheetRuleRefs,
  error,
  dismiss: () => ruleDialog.value?.close(),
  saved(target, refs, conflict) {
    emit("change", target, refs);
    if (!conflict) success("규정 연결을 저장했습니다.");
  },
});

function selectedRulePreview(ruleKey) {
  const rule = ruleResults.value.find(candidate => candidate.rule_key === ruleKey)
    || item.value?.rule_refs?.references?.find(candidate => candidate.rule_key === ruleKey);
  if (!rule) return ruleKey;
  return `${ruleDocumentLabel(rule.document)} ${rule.citation} · ${ruleKey}`;
}

defineExpose({
  open(item) {
    if (props.disabled) return;
    void open(item);
    ruleDialog.value.showModal();
  },
});
</script>

<template>
  <dialog ref="ruleDialog" class="rule-dialog" aria-labelledby="rule-dialog-title" @cancel.prevent="close">
    <form method="dialog" class="rule-dialog-card" @submit.prevent="runRuleSearch">
      <div class="rule-dialog-header">
        <div class="rule-dialog-title">
          <strong id="rule-dialog-title">규정 연결</strong>
          <p>{{ item?.name }}</p>
        </div>
        <button type="button" class="btn btn-ghost btn-sm rule-dialog-close" aria-label="닫기" @click="close">닫기</button>
      </div>
      <div class="rule-search-row">
        <select class="filter-input" aria-label="규정 문서" v-model="ruleDocument">
          <option value="">전체 규정</option>
          <option value="formula-technical">차량기술규정</option>
          <option value="formula-competition">경기진행규정</option>
        </select>
        <input class="node-name-input" v-model="ruleQuery" aria-label="규정 검색어" maxlength="200" placeholder="문구, 인용 또는 rule_key 검색" />
        <button class="btn btn-primary btn-sm" type="submit" :disabled="disabled || saving || ruleSearching">검색</button>
      </div>
      <div class="rule-results" aria-live="polite">
        <span v-if="ruleSearching" class="rule-empty">검색 중…</span>
        <label v-for="rule in ruleResults" v-else :key="rule.rule_key" class="rule-result">
          <input type="checkbox" :value="rule.rule_key" v-model="selectedRuleKeys" />
          <span>
            <strong>{{ ruleDocumentLabel(rule.document) }} {{ rule.citation }}</strong>
            <small>{{ rule.rule_key }}</small>
            <span>{{ rule.text }}</span>
          </span>
        </label>
        <span v-if="!ruleSearching && !ruleResults.length" class="rule-empty">검색 결과가 없습니다. 먼저 규정집에 영구 키가 등록되었는지 확인하세요.</span>
      </div>
      <div class="rule-selected" v-if="selectedRuleKeys.length">
        <strong>선택 {{ selectedRuleKeys.length }}개</strong>
        <span v-for="ruleKey in selectedRuleKeys" :key="ruleKey">{{ selectedRulePreview(ruleKey) }}</span>
      </div>
      <div class="rule-dialog-actions">
        <button type="button" class="btn btn-ghost btn-sm" :disabled="disabled || saving" @click="saveRuleStatus('needs_review')">연결 지우기</button>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="disabled || saving" @click="saveRuleStatus('no_direct_rule')">직접 대응 규정 없음</button>
        <button type="button" class="btn btn-primary btn-sm" :disabled="disabled || saving || !selectedRuleKeys.length" @click="saveRuleStatus('verified')">선택 규정 저장</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.node-name-input {
  flex: 1;
  min-width: 0;
  padding: 0.375rem 0.625rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  font-size: 0.875rem;
  background: var(--bg-input);
  color: var(--text-primary);
}

.node-name-input:focus {
  outline: none;
  border-color: var(--accent-primary);
}

.rule-dialog {
  width: min(760px, calc(100vw - 2rem));
  max-height: min(760px, calc(100vh - 2rem));
  max-height: min(760px, calc(100dvh - 2rem));
  margin: auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: 14px;
  background: var(--bg-card);
  color: var(--text-primary);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35);
}

.rule-dialog::backdrop { background: rgba(0, 0, 0, 0.55); }

.rule-dialog-card {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  max-height: inherit;
  padding: 1rem;
  overflow: hidden;
}

.rule-dialog-header,
.rule-dialog-actions,
.rule-search-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.rule-dialog-header {
  flex: 0 0 auto;
  align-items: flex-start;
  justify-content: space-between;
}
.rule-dialog-title { flex: 1 1 auto; min-width: 0; }
.rule-dialog-header p {
  max-height: 6.5rem;
  margin: 0.25rem 0 0;
  overflow-y: auto;
  color: var(--text-secondary);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
.rule-dialog-close {
  flex: 0 0 auto;
  white-space: nowrap;
}
.rule-search-row { flex: 0 0 auto; }
.rule-search-row .node-name-input { flex: 1; }
.rule-dialog-actions { flex: 0 0 auto; justify-content: flex-end; flex-wrap: wrap; }

.rule-results {
  flex: 1 1 420px;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--border-color);
  border-radius: 10px;
}

.rule-result {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.625rem;
  padding: 0.75rem;
  border-bottom: 1px solid var(--border-color);
  cursor: pointer;
}

.rule-result:last-child { border-bottom: 0; }
.rule-result > span { display: flex; flex-direction: column; gap: 0.2rem; min-width: 0; }
.rule-result small { color: var(--text-tertiary); overflow-wrap: anywhere; }
.rule-result span span {
  color: var(--text-secondary);
  font-size: 0.8125rem;
  line-height: 1.45;
  white-space: pre-wrap;
}
.rule-empty { display: block; padding: 2rem 1rem; text-align: center; color: var(--text-tertiary); }
.rule-selected {
  display: flex;
  flex: 0 1 auto;
  flex-direction: column;
  gap: 0.2rem;
  max-height: 5rem;
  overflow-y: auto;
  color: var(--text-secondary);
  font-size: 0.8125rem;
}

@media (max-width: 640px) {
  .rule-search-row { align-items: stretch; flex-direction: column; }
  .rule-dialog-actions > .btn { flex: 1 1 auto; }
}
</style>
