import { computed, ref } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function useTypeColors(year, fetchVehicleTypes) {
  const types = ref([]);
  const colors = computed(() => Object.fromEntries(types.value.map(t => [t.name, t.color])));
  const requests = createLatestRequest();
  let loadedYear;
  let pending;

  function reset() {
    requests.invalidate();
    types.value = [];
    loadedYear = pending = undefined;
  }

  async function load({ force = false } = {}) {
    const target = year.value;
    if (pending?.year === target && !force) return pending.promise;
    if (loadedYear === target && !force) return;
    const current = requests.begin();
    const promise = fetchVehicleTypes(target).then(list => {
      if (!current() || year.value !== target) return;
      types.value = list;
      loadedYear = target;
    }).catch(() => {
      // Colors are optional. Retain the previous palette and retry on refresh.
      if (current()) loadedYear = undefined;
    }).finally(() => {
      if (current()) pending = undefined;
    });
    pending = { year: target, promise };
    return promise;
  }
  return { types, colors, load, reset };
}

// Only a reset or explicit reload supersedes an active read. Continuous SSE
// traffic gets one trailing read without postponing the first one indefinitely.
export function createScoreRefresh(read) {
  let pending = null;
  let timer = null;
  let queued = false;

  function reset() {
    clearTimeout(timer);
    timer = pending = null;
    queued = false;
  }

  async function load() {
    reset();
    const edits = [];
    pending = edits;
    const current = () => pending === edits;
    try {
      await read(current, edits);
    } finally {
      if (current()) {
        pending = null;
        if (queued) void load();
      }
    }
  }

  function refresh() {
    if (timer !== null || queued) return;
    timer = setTimeout(() => {
      timer = null;
      if (pending) queued = true;
      else void load();
    }, 250);
  }

  function patch(edit) {
    edit();
    pending?.push(edit);
    refresh();
  }

  return { load, refresh, patch, reset };
}

export function useScoreSnapshot(year, fetchScore, error) {
  const entries = ref({});
  const inspection = ref({ categories: [], teams: {} });
  const events = ref([]);
  const manualScores = ref({});
  const penalties = ref({});
  const settings = ref({});
  const energy = ref({ teams: {}, config: {}, references: {} });

  function apply(data) {
    entries.value = data.entries;
    inspection.value = data.inspection || { categories: [], teams: {} };
    events.value = data.events || [];
    manualScores.value = data.manualScores || {};
    penalties.value = data.penalties || {};
    settings.value = data.settings || {};
    energy.value = data.energy || { teams: {}, config: {}, references: {} };
  }

  const reads = createScoreRefresh(async (current, edits) => {
    const target = year.value;
    try {
      const data = await fetchScore(target);
      if (!current() || year.value !== target) return;
      apply(data);
      // Preserve field updates received after this snapshot was requested.
      for (const edit of edits) edit();
    } catch {
      if (current() && year.value === target) error("성적 데이터를 가져올 수 없습니다.");
    }
  });

  function reset() {
    reads.reset();
    apply({ entries: {} });
  }

  function acceptPenalty(update) {
    if (!update || update.year !== year.value) return;
    const { event_type, cone_penalty, oc_penalty, start_delay } = update;
    reads.patch(() => {
      penalties.value[event_type] ??= {};
      Object.assign(penalties.value[event_type], { cone_penalty, oc_penalty, start_delay });
    });
  }

  function acceptSetting(update) {
    if (!update || update.year !== year.value) return;
    const { event_type, setting_key, value } = update;
    reads.patch(() => {
      settings.value[event_type] ??= {};
      settings.value[event_type][setting_key] = value;
    });
  }

  return {
    entries, inspection, events, manualScores, penalties, settings, energy,
    load: reads.load, refresh: reads.refresh, patch: reads.patch, reset, acceptPenalty, acceptSetting,
  };
}
