import { calculateAdjustedResult } from "./adjusted-result.mjs";

export function enabledEvents(modes) {
  if (!Array.isArray(modes)) throw new TypeError("Invalid traffic event modes");
  const seen = new Set();
  const events = [];
  for (const mode of modes) {
    const type = mode?.event_type;
    if (typeof type !== "string" || !type.trim() || seen.has(type) || ![0, 1, false, true].includes(mode.enabled)) {
      throw new TypeError("Invalid traffic event mode");
    }
    seen.add(type);
    if (mode.enabled && type !== "내구") events.push(type);
  }
  return events;
}

export function finishedRun(run) {
  return run.status == null && Number.isInteger(run.result) && run.result > 0;
}

export function bestRunIndex(type, runs, penalty) {
  let best = -1;
  let bestTime = Infinity;
  for (const [index, run] of runs.entries()) {
    if (!finishedRun(run)) continue;
    const time = calculateAdjustedResult(type, run, penalty);
    // Equal adjusted times retain the first run in file/row order.
    if (time < bestTime) {
      bestTime = time;
      best = index;
    }
  }
  return best;
}

export function selectEventResult(type, allRuns, penalty) {
  const best = allRuns[bestRunIndex(type, allRuns, penalty)];
  if (best) return { result: best.result, status: null, cones: best.cones, oc: best.oc, allRuns };
  let status = "DNS";
  let lastTime = -Infinity;
  for (const run of allRuns) {
    if (run.status === "DNF" || run.status === "DSQ") {
      const time = Date.parse(run.time || "") || 0;
      if (time >= lastTime) {
        lastTime = time;
        status = run.status;
      }
    }
  }
  return { result: null, status, cones: 0, oc: 0, allRuns };
}

export function eventResults(types, groups, entries, penalties) {
  const byType = new Map(types.map(type => [type, {}]));
  for (const { records } of groups) {
    for (const { num, type, time, result, status = null, cones, oc } of records) {
      const teams = byType.get(type);
      if (!teams || !Object.hasOwn(entries, num)) continue;
      (teams[num] ??= []).push({ time, result, status, cones: cones || 0, oc: oc || 0 });
    }
  }
  return types.map(type => ({
    type,
    records: Object.fromEntries(Object.entries(byType.get(type)).map(([num, runs]) =>
      [num, selectEventResult(type, runs, penalties[type])],
    )),
  }));
}
