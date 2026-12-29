import { ref, watch } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";
import { currentCompetitionYear } from "../../../../../../shared/common/competition-year.mjs";

export function editableFileName(file, now) {
  const prefix = `FSK ${currentCompetitionYear(now)} `;
  return file?.startsWith(prefix) && file.slice(prefix.length).trim() || null;
}

export function useRecordFile(selectedFile, fetchRecord, onError) {
  const records = ref([]);
  const loading = ref(false);
  const lastLoadedFile = ref(null);
  const reading = ref(false);
  const reads = createLatestRequest();
  const selection = createLatestRequest();
  let current = selection.begin();
  const writes = new Map();

  watch(selectedFile, () => {
    current = selection.begin();
    reads.invalidate();
    writes.clear();
    records.value = [];
    lastLoadedFile.value = null;
    loading.value = reading.value = false;
  }, { flush: "sync" });

  async function read({ background = false, empty = false } = {}) {
    const name = selectedFile.value;
    const latest = reads.begin();
    if (!name || empty) {
      records.value = [];
      lastLoadedFile.value = name;
      loading.value = reading.value = false;
      return;
    }
    reading.value = true;
    if (!background) loading.value = true;
    try {
      const data = await fetchRecord(name);
      if (!latest()) return;
      records.value = data;
      lastLoadedFile.value = name;
    } catch (error) {
      if (!latest()) return;
      if (!background || error?.status === 404) records.value = [];
      onError(error);
    } finally {
      if (latest()) loading.value = reading.value = false;
    }
  }

  function capture(record) {
    const name = selectedFile.value;
    const active = current;
    const rowid = record?.rowid;
    const recordId = record?.recordId;
    const matches = row => row.rowid === rowid && row.recordId === recordId;
    const find = () => active() && records.value.find(matches);
    return { name, active, rowid, recordId, matches, find };
  }

  // Even A -> B -> A invalidates the first A's writes. Merge only the
  // requested field so simultaneous edits to other fields survive.
  async function change(record, field, send) {
    const target = capture(record);
    if (!editableFileName(target.name) || !target.find() || !Number.isSafeInteger(target.recordId)) return false;
    const key = target.recordId + "/" + field;
    const token = Symbol();
    writes.set(key, token);
    try {
      const updated = await send(target);
      if (writes.get(key) !== token || !target.active()) return false;
      if (field === "remove") {
        records.value = records.value.filter(row => !target.matches(row));
      } else {
        const row = target.find();
        if (!row) return false;
        row[field] = updated[field];
      }
      return true;
    } catch (error) {
      if (target.active() && writes.get(key) === token) throw error;
      return false;
    } finally {
      if (writes.get(key) === token) writes.delete(key);
    }
  }

  return { records, loading, reading, lastLoadedFile, read, capture, change };
}
