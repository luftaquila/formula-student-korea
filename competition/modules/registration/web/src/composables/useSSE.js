import { ref } from "vue";
import { validStatus } from "./registration-state.js";
import { currentCompetitionYear } from "@shared/common/competition-year.mjs";
import { createServiceSSE, parseSSEData } from "@shared/browser/useSSE.js";

const year = currentCompetitionYear();
const {
  on,
  useSSE: useConnection,
  connected,
  reconnected,
} = createServiceSSE(
  "/competition/api/v1/registration",
  `/api/events?year=${encodeURIComponent(year)}`,
  data => validStatus(data, year),
);

const statusEvent = ref(null);
const registrationRevision = ref(0);
const entriesRevision = ref(0);

function updateStatus(event) {
  const data = parseSSEData(event);
  if (!data || data.year !== year) return null;
  statusEvent.value = data;
  return data;
}

on("init", updateStatus);
on("registration", (event) => {
  if (!updateStatus(event)) return;
  registrationRevision.value += 1;
});
on("entries", (event) => {
  const data = parseSSEData(event);
  if (!data || data.year !== year) return;
  entriesRevision.value += 1;
});

export function useRegistrationSSE() {
  useConnection();
  return {
    statusEvent,
    registrationRevision,
    entriesRevision,
    connected,
    reconnected,
  };
}
