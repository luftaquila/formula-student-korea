import { ref } from "vue";
import { createLatestRequest } from "../../../../../shared/browser/latest-request.js";

// A response can become stale while reading JSON or fetching the entry that
// belongs to a mapping. Publish all fields together, including loading errors.
export function useDocumentYear(read) {
  const data = ref(null);
  const loading = ref(true);
  const failure = ref("");
  const requests = createLatestRequest();

  async function load(year) {
    const current = requests.begin();
    loading.value = true;
    data.value = null;
    failure.value = "";
    try {
      const result = await read(year);
      if (current()) data.value = result;
    } catch (error) {
      if (current()) failure.value = error.message || "데이터를 불러오지 못했습니다.";
    } finally {
      if (current()) loading.value = false;
    }
  }

  return { data, loading, failure, load, invalidate: requests.invalidate };
}

export async function dashboardForYear(year, { request, fetchAdminEntries, fetchVehicleTypes }) {
  if (year == null) return null;
  const json = async url => (await request(url)).json();
  const [sessions, entries, studentTeams, students, types] = await Promise.all([
    json(`/api/admin/sessions/summary?year=${year}`),
    fetchAdminEntries(year),
    json(`/api/admin/student-teams?year=${year}`),
    json("/api/admin/students"),
    fetchVehicleTypes(year).catch(() => []),
  ]);
  return {
    year, sessions, entries, studentTeams, students,
    typeColors: Object.fromEntries(types.map(type => [type.name, type.color])),
  };
}

export async function sessionsForStudent(year, { request, fetchEntries }) {
  const query = year == null ? "" : `?year=${encodeURIComponent(year)}`;
  const response = await request("/api/sessions" + query);
  const result = await response.json();
  const entries = result.team ? await fetchEntries(result.team.year) : {};
  return { ...result, entries };
}
