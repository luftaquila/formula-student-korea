import { computed, ref } from "vue";
import { ROLE_SORT_ORDER } from "../../../shared/common/constants.js";

export function useAccountTable(rows, initialKey = "", initialOrder = "asc") {
  const selectedIds = ref(new Set());
  const sortKey = ref(initialKey);
  const sortOrder = ref(initialOrder);

  const allSelected = computed(() => rows.value.length > 0 && rows.value.every(row => selectedIds.value.has(row.id)));
  function toggleAll() {
    selectedIds.value = allSelected.value ? new Set() : new Set(rows.value.map(row => row.id));
  }
  function toggleOne(id) {
    if (selectedIds.value.has(id)) selectedIds.value.delete(id);
    else selectedIds.value.add(id);
  }
  function handleSort(key) {
    sortOrder.value = sortKey.value === key && sortOrder.value === "asc" ? "desc" : "asc";
    sortKey.value = key;
  }
  function getSortIcon(key) {
    if (sortKey.value !== key) return "↕";
    return sortOrder.value === "asc" ? "↑" : "↓";
  }
  const sorted = computed(() => {
    const key = sortKey.value;
    if (!key) return rows.value;
    const direction = sortOrder.value === "asc" ? 1 : -1;
    const value = key === "role" ? user => ROLE_SORT_ORDER[user.role] || 0
      : row => String(row[key] || "").toLowerCase();
    return [...rows.value].sort((a, b) => {
      const left = value(a), right = value(b);
      return left < right ? -direction : left > right ? direction : 0;
    });
  });

  return { selectedIds, allSelected, toggleAll, toggleOne, sorted, handleSort, getSortIcon };
}
