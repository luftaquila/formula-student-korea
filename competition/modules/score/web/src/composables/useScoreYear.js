import { ref } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function useScoreYear(year, { fetchEntryYears, reset, load, error }) {
  const availableYears = ref([]);
  const loading = ref(true);
  const selections = createLatestRequest();

  async function select(initial) {
    const current = selections.begin();
    loading.value = true;
    try {
      if (initial) {
        const years = await fetchEntryYears();
        if (!current()) return;
        availableYears.value = years;
        if (years.length && !years.includes(year.value)) year.value = years[0];
      }
      reset();
      await load();
    } catch {
      if (current()) error("데이터를 가져올 수 없습니다.");
    } finally {
      if (current()) loading.value = false;
    }
  }

  function dispose() {
    selections.invalidate();
    reset();
  }

  return {
    availableYears, loading, initialize: () => select(true), onYearChange: () => select(false), dispose,
  };
}
