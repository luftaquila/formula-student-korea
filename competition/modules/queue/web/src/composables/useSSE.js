import { ref } from "vue";
import { createServiceSSE, parseSSEData } from "@shared/browser/useSSE.js";

import { validInspections, validQueueSnapshot } from "./useInspectionQueue.js";

const { on, useSSE: useConnection, reconnected, connected } = createServiceSSE(
  "/competition/api/v1/queue", "/api/events", validQueueSnapshot,
);

// Shared state across all components
const activeInspections = ref([]);
const lastQueueUpdate = ref(null);
const allBooths = ref({});
const lastBoothUpdate = ref(null);
const lastPenaltyUpdate = ref(null);
const lastEntriesUpdate = ref(null);

on("init", (e) => {
  const data = parseSSEData(e);
  if (!validQueueSnapshot(data)) return;
  activeInspections.value = data.activeInspections;
  allBooths.value = data.allBooths;
});

on("inspections", (e) => {
  const data = parseSSEData(e);
  if (!validInspections(data?.activeInspections)) return;
  activeInspections.value = data.activeInspections;
});

on("queue", (e) => {
  const data = parseSSEData(e);
  if (!validInspections(data?.activeInspections)) return;
  activeInspections.value = data.activeInspections;
  lastQueueUpdate.value = { type: data.type, timestamp: Date.now() };
});

on("booth", (e) => {
  const data = parseSSEData(e);
  if (typeof data?.type !== "string" || !Array.isArray(data.booths)) return;
  allBooths.value[data.type] = data.booths;
  lastBoothUpdate.value = { type: data.type, timestamp: Date.now() };
});

on("penalties", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  lastPenaltyUpdate.value = { timestamp: Date.now() };
});

on("entries", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  lastEntriesUpdate.value = { ...data, timestamp: Date.now() };
});

export function useSSE(enabled = true) {
  useConnection(enabled);

  return {
    connected,
    activeInspections,
    lastQueueUpdate,
    allBooths,
    lastBoothUpdate,
    lastPenaltyUpdate,
    lastEntriesUpdate,
    reconnected,
  };
}
