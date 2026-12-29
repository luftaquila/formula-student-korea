import { ref, watch } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function validInspections(items) {
  return Array.isArray(items) && items.every((item) => typeof item?.type === "string" && item.type);
}

export function validQueueSnapshot(data) {
  return validInspections(data?.activeInspections) &&
    !!data.allBooths && typeof data.allBooths === "object" && !Array.isArray(data.allBooths) &&
    Object.values(data.allBooths).every((rows) => Array.isArray(rows) && rows.every((row) => Number.isInteger(row?.booth_num)));
}

export function useInspectionQueue(connected, fetchQueue, onError) {
  const currentTab = ref("");
  const currentQueue = ref([]);
  const boothSelectedTeam = ref({});
  const queueReady = ref(false);
  const queueFailed = ref(false);
  const request = createLatestRequest();

  async function refreshQueue(type = currentTab.value) {
    if (!type || type !== currentTab.value || !connected.value) return;
    const current = request.begin();
    queueReady.value = false;
    queueFailed.value = false;
    try {
      const rows = await fetchQueue(type);
      if (!current()) return;
      const waiting = new Set(rows.map((row) => row.num));
      for (const [booth, num] of Object.entries(boothSelectedTeam.value)) {
        if (!waiting.has(num)) delete boothSelectedTeam.value[booth];
      }
      currentQueue.value = rows;
      queueReady.value = true;
    } catch {
      if (!current()) return;
      queueFailed.value = true;
      onError("대기열을 가져올 수 없습니다.");
    }
  }

  watch([currentTab, connected], ([type, online], [previous]) => {
    request.invalidate();
    queueReady.value = false;
    queueFailed.value = false;
    boothSelectedTeam.value = {};
    if (type !== previous) currentQueue.value = [];
    if (online && type) void refreshQueue(type);
  }, { flush: "sync" });

  return { currentTab, currentQueue, boothSelectedTeam, queueReady, queueFailed, refreshQueue, stop: request.invalidate };
}
