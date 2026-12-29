import { calculateAdjustedResult } from "./adjusted-result.mjs";

export function energyPoints(result) {
  return result?.status === "SCORED" ? result.score : result?.status === "DSQ" ? 0 : null;
}

export function eventPoints(status, time, best, { total = 0, finish = 0, cutoff = 0 } = {}) {
  if (status === "DNF" || status === "DSQ") return 0;
  if (status || time == null) return null;
  if (time <= 0) return finish;
  const ratio = cutoff / 100;
  if (best == null || best <= 0 || ratio <= 1) return null;
  if (time >= best * ratio) return finish;
  const points = (total - finish) * (ratio * best / time - 1) / (ratio - 1) + finish;
  return Math.max(finish, Math.min(total, Number(points.toFixed(2))));
}

export function scoreTotals({ entries, events, penalties, settings, manualScores, energy }) {
  const eventScoreMap = {};
  const totalScoreMap = {};
  for (const { type, records } of events) {
    let best = null;
    const times = {};
    for (const [num, record] of Object.entries(records)) {
      const time = calculateAdjustedResult(type, record, penalties[type]);
      times[num] = time;
      if (time > 0 && (best == null || time < best)) best = time;
    }
    const points = {};
    for (const [num, time] of Object.entries(times)) {
      points[num] = eventPoints(records[num].status, time, best, settings[type]);
    }
    eventScoreMap[type] = points;
  }
  for (const num of Object.keys(entries)) {
    const manual = manualScores[num] ?? {};
    let total = 0;
    for (const { type } of events) total += eventScoreMap[type][num] ?? 0;
    total += manual.report ?? 0;
    total += energyPoints(energy?.teams?.[num]) ?? 0;
    total += manual.bonus ?? 0;
    total -= manual.deduction ?? 0;
    totalScoreMap[num] = Number(total.toFixed(2));
  }
  return { eventScoreMap, totalScoreMap };
}
