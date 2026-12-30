import { onScopeDispose, ref, watch } from "vue";

export function useSheetSummary(year, events, fetchSheetSummary, error) {
  const summary = ref({ categories: [], teams: {} });
  let reading;

  // Keep events received after the request started when replacing the snapshot.
  function update(event, field, value) {
    if (event?.year !== year.value) return;
    const apply = teams => {
      const team = teams[event.team_num] ??= { results: {}, inspectors: {} };
      team[field][event.category_id] = value;
    };
    apply(summary.value.teams);
    reading?.push(apply);
  }
  watch(events.lastUpdate, event => update(event, "results", event?.result), { flush: "sync" });
  watch(events.lastInspectorUpdate, event => update(event, "inspectors", event?.inspectors ?? []), { flush: "sync" });

  async function reload() {
    const selected = year.value;
    const changes = reading = [];
    try {
      const data = await fetchSheetSummary(selected);
      if (reading !== changes || year.value !== selected) return;
      for (const apply of changes) apply(data.teams);
      summary.value = data;
    } catch {
      if (reading !== changes || year.value !== selected) return;
      summary.value = { categories: [], teams: {} };
      error("검차 결과를 가져올 수 없습니다.");
    } finally {
      if (reading === changes) reading = null;
    }
  }

  watch(events.reconnected, reload);
  onScopeDispose(() => { reading = null; });
  return { summary, reload };
}
