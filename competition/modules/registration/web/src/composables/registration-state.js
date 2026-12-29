import { ref } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function validStatus(data, year) {
  return data?.year === year && typeof data.open === "boolean" &&
    Number.isSafeInteger(data.waiting) && data.waiting >= 0;
}

export function createRegistrationState(year, api) {
  const status = ref(null);
  const teams = ref({});
  const statusError = ref("");
  const teamsError = ref("");
  const statusRequest = createLatestRequest();
  const rosterRequest = createLatestRequest();

  async function loadStatus() {
    const current = statusRequest.begin();
    try {
      const result = await api.fetchStatus(year);
      if (!current()) return;
      if (!validStatus(result, year)) throw new Error("등록 대기 상태를 확인할 수 없습니다.");
      status.value = result;
      statusError.value = "";
    } catch (error) {
      if (!current()) return;
      status.value = null;
      statusError.value = api.errorMessage(error);
    }
  }

  function receiveStatus(data) {
    if (data?.year !== year) return;
    if (!validStatus(data, year)) return loadStatus();
    statusRequest.invalidate();
    status.value = data;
    statusError.value = "";
  }

  async function loadTeams() {
    const current = rosterRequest.begin();
    teams.value = {};
    try {
      const result = await api.fetchTeams(year);
      if (!current()) return;
      teams.value = result;
      teamsError.value = "";
    } catch (error) {
      if (current()) teamsError.value = api.errorMessage(error);
    }
  }

  function recoverRoster() {
    if (teamsError.value) return loadTeams();
  }

  function stop() {
    statusRequest.invalidate();
    rosterRequest.invalidate();
  }
  return { status, teams, statusError, teamsError, loadStatus, receiveStatus, loadTeams, recoverRoster, stop };
}
