import { onScopeDispose, ref, shallowRef, watch } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function useRuleSearch(year, { search, update, saved, error, dismiss }) {
  const item = shallowRef(null);
  const ruleDocument = ref("");
  const ruleQuery = ref("");
  const ruleResults = ref([]);
  const selectedRuleKeys = ref([]);
  const ruleSearching = ref(false);
  const saving = ref(false);
  const lookup = createLatestRequest();
  const session = createLatestRequest();
  let currentItem = () => false;

  function clearResults() {
    lookup.invalidate();
    ruleResults.value = [];
    ruleSearching.value = false;
  }

  function close() {
    session.invalidate();
    clearResults();
    item.value = null;
    selectedRuleKeys.value = [];
    saving.value = false;
    dismiss();
  }

  watch(year, close, { flush: "sync" });
  watch([ruleDocument, ruleQuery], clearResults, { flush: "sync" });
  onScopeDispose(close);

  async function runRuleSearch() {
    if (!item.value) return;
    const current = lookup.begin();
    ruleSearching.value = true;
    try {
      const result = await search(year.value, ruleDocument.value, ruleQuery.value);
      if (current()) ruleResults.value = result.rules;
    } catch (e) {
      if (!current()) return;
      error(e.message || "규정 카탈로그를 검색할 수 없습니다.");
      ruleResults.value = [];
    } finally {
      if (current()) ruleSearching.value = false;
    }
  }

  function open(target) {
    currentItem = session.begin();
    clearResults();
    item.value = target;
    selectedRuleKeys.value = (target.rule_refs?.references || []).map(ref => ref.rule_key);
    ruleQuery.value = target.name;
    ruleDocument.value = "";
    saving.value = false;
    return runRuleSearch();
  }

  async function saveRuleStatus(status) {
    const target = item.value;
    const current = currentItem;
    if (!target || saving.value) return;
    saving.value = true;
    try {
      const keys = status === "verified" ? [...selectedRuleKeys.value] : [];
      const refs = await update(target.id, target.rule_refs, status, keys);
      if (!current()) return;
      saved(target, refs);
      close();
    } catch (e) {
      if (!current()) return;
      if (e.status === 409 && e.data?.code === "INSPECTION_STALE_WRITE" && e.data.current?.rule_refs) {
        saved(target, e.data.current.rule_refs, true);
        close();
      }
      error(e.message || "규정 연결을 저장할 수 없습니다.");
    } finally {
      if (current()) saving.value = false;
    }
  }

  return {
    item, ruleDocument, ruleQuery, ruleResults, selectedRuleKeys, ruleSearching, saving,
    runRuleSearch, open, close, saveRuleStatus,
  };
}
