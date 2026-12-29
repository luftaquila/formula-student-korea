import { onScopeDispose, toValue, watch } from "vue";

// Capture the year before opening a picker or starting a request. A switch
// away and back must invalidate the first visit just like changing years.
export function useYearScope(selectedYear) {
  let generation = 0;
  const invalidate = () => { generation++; };
  watch(selectedYear, invalidate, { flush: "sync" });
  onScopeDispose(invalidate);

  return function capture() {
    const mine = generation;
    const year = toValue(selectedYear);
    return { year, current: () => mine === generation && toValue(selectedYear) === year };
  };
}
