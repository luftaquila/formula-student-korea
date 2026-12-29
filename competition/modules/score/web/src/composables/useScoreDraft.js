import { ref, watch } from "vue";

// Retain typed text across score updates, but only for the same visible team.
export function useScoreDraft(rows, onChange = () => {}) {
  const cell = ref(null);
  const value = ref(null);

  function clear() {
    cell.value = null;
    value.value = null;
    onChange();
  }

  watch(rows, list => {
    const current = cell.value;
    if (current && !list.some(row => row.num === current.num && row.id === current.teamId)) clear();
  }, { flush: "sync" });

  function editing(num, field) {
    return cell.value?.num === num && cell.value?.field === field;
  }

  function display(num, field, stored) {
    return editing(num, field) ? value.value : stored;
  }

  function focus(num, field, event) {
    const team = rows.value.find(row => row.num === num);
    if (!team) return clear();
    cell.value = { num, field, teamId: team.id };
    value.value = event.target.value;
    onChange();
  }

  function input(num, field, event) {
    if (!editing(num, field)) return;
    value.value = event.target.value;
    onChange();
  }

  return { cell, value, editing, display, focus, input, clear };
}
