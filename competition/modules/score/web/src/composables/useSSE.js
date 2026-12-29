import { ref } from "vue";
import { createServiceSSE, parseSSEData } from "@shared/browser/useSSE.js";

const { on, useSSE: useConnection, reconnected } = createServiceSSE("/competition/api/v1/score", "/api/score/events");

// Shared state across all components
const lastEntryUpdate = ref(null);
const lastInspectionUpdate = ref(null);
const lastAnswerUpdate = ref(null);
const lastTrafficRecordUpdate = ref(null);
const lastManualScoreUpdate = ref(null);
const lastPenaltyUpdate = ref(null);
const lastSettingUpdate = ref(null);
const lastEnduranceUpdate = ref(null);
const lastPublicationUpdate = ref(null);

function parseSSE(e, target) {
  const data = parseSSEData(e);
  if (data) target.value = { ...data, timestamp: Date.now() };
}

on("inspection:category-result", (e) => parseSSE(e, lastInspectionUpdate));
on("inspection:answer", (e) => parseSSE(e, lastAnswerUpdate));
on("traffic:records", (e) => parseSSE(e, lastTrafficRecordUpdate));
on("traffic:record-visibility", (e) => parseSSE(e, lastTrafficRecordUpdate));
on("traffic:event-mode", (e) => parseSSE(e, lastTrafficRecordUpdate));
on("entry:entries", (e) => parseSSE(e, lastEntryUpdate));
on("manual-score", (e) => parseSSE(e, lastManualScoreUpdate));
on("penalty", (e) => parseSSE(e, lastPenaltyUpdate));
on("setting", (e) => parseSSE(e, lastSettingUpdate));
on("endurance", (e) => parseSSE(e, lastEnduranceUpdate));
on("publication", (e) => parseSSE(e, lastPublicationUpdate));
on("refresh", () => { reconnected.value = Date.now(); });

export function useSSE() {
  useConnection();

  return {
    lastEntryUpdate,
    lastInspectionUpdate,
    lastAnswerUpdate,
    lastTrafficRecordUpdate,
    lastManualScoreUpdate,
    lastPenaltyUpdate,
    lastSettingUpdate,
    lastEnduranceUpdate,
    lastPublicationUpdate,
    reconnected,
  };
}
