import { coursePenaltyMs } from "./adjusted-result.mjs";

// Times are milliseconds. The two driver penalties and the rates are seconds.
// Only the input view displays a partial penalty before both drivers finish.
export function calculateEnduranceTimes(row = {}, penalty = {}) {
  const pair = (field) => Number(row[`driver1_${field}`] ?? 0) + Number(row[`driver2_${field}`] ?? 0);
  const complete = row.driver1_time != null && row.driver2_time != null;
  const driving = complete ? pair("time") + Number(row.driver_change_time ?? 0) : null;
  const delay = pair("start_delay") * (penalty.start_delay ?? 0) * 1000;
  const manual = pair("penalty") * 1000;
  const cones = pair("cones");
  const oc = pair("oc");
  const course = coursePenaltyMs({ cones, oc }, penalty);
  // The aggregate stores course counts separately for re-scoring after an edit.
  const result = !row.status && complete ? driving + delay + manual : null;
  return {
    driving, delay, manual, course, cones, oc,
    penaltyTime: delay + manual + course,
    result,
    final: result == null ? null : result + course,
  };
}

export function enduranceResults(rows, penalty) {
  const records = {};
  for (const row of rows) {
    if (row.status) {
      records[row.team_num] = { result: null, status: row.status, cones: 0, oc: 0, allRuns: [] };
      continue;
    }
    const { result, cones, oc } = calculateEnduranceTimes(row, penalty);
    if (result != null) records[row.team_num] = { result, status: null, cones, oc, allRuns: [] };
  }
  return records;
}
