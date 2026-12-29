import { computed, ref, shallowReactive, watch } from "vue";

// Keep confirmed values separate from optimistic edits. Removing a failed
// edit reveals the latest confirmed value, including any intervening SSE.
export function useEnduranceCells(year, { entries, read, write, refresh, error }) {
  const confirmed = ref({});
  const edits = shallowReactive(new Map());
  let reading;

  const rows = computed(() => {
    if (!edits.size) return confirmed.value;
    const data = { ...confirmed.value };
    for (const edit of edits.values()) {
      if (!edit.remote.value) data[edit.num] = { ...data[edit.num], [edit.field]: edit.value };
    }
    return data;
  });

  function reset() {
    reading = null;
    edits.clear();
    confirmed.value = {};
  }

  watch(entries, (next, previous) => {
    const changed = Object.keys(previous).filter(num => previous[num].id !== next[num]?.id);
    if (!changed.length) return;
    for (const [key, edit] of edits) {
      if (next[edit.num]?.id !== edit.teamId) edits.delete(key);
    }
    for (const num of changed) delete confirmed.value[num];
    // A previous read may still describe the original holder of a number.
    reading = null;
    if (Object.keys(next).length) void load();
  }, { flush: "sync" });

  function set(num, field, value) {
    confirmed.value[num] ??= {};
    confirmed.value[num][field] = value;
    // A late initial fetch must retain the other cells as well as streamed edits.
    if (reading) (reading[num] ??= {})[field] = value;
  }

  async function load() {
    const target = year.value;
    const changes = reading = {};
    try {
      const data = await read(target);
      if (reading !== changes || target !== year.value) return;
      for (const [num, patch] of Object.entries(changes)) Object.assign(data[num] ??= {}, patch);
      confirmed.value = data;
    } catch {
      if (reading === changes && target === year.value) error("내구 기록을 가져올 수 없습니다.");
    } finally {
      if (reading === changes) reading = null;
    }
  }

  function receive({ year: target, team_num: num, field, value }) {
    if (target !== year.value) return;
    const key = `${num}/${field}`;
    // An echo for the in-flight write must not hide a newer queued edit.
    const remote = edits.get(key)?.queue.remote;
    if (remote) remote.value = true;
    set(num, field, value);
  }

  function save(num, field, value, recalculate = true) {
    const target = year.value;
    const key = `${num}/${field}`;
    const teamId = entries.value[num]?.id;
    if (!teamId) return;
    const previous = edits.get(key);
    const queue = previous?.queue ?? {};
    const edit = { num, teamId, field, value, queue, remote: ref(false) };
    edits.set(key, edit);
    const current = () => year.value === target && edits.get(key)?.queue === queue;
    async function persist() {
      if (!current()) return;
      queue.remote = edit.remote;
      try {
        await write(target, num, field, value, teamId);
        if (!current()) return;
        if (!edit.remote.value) set(num, field, value);
        if (recalculate) refresh();
        if (edits.get(key) === edit) return true;
      } catch {
        if (!current() || edits.get(key) !== edit) return;
        error("저장에 실패했습니다.");
        return false;
      } finally {
        if (edits.get(key) === edit) edits.delete(key);
      }
    }
    edit.pending = previous ? previous.pending.then(persist) : persist();
    return edit.pending;
  }

  return { rows, load, save, receive, reset };
}
