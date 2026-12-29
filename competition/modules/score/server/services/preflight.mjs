import { createTeamPreflight } from "../../../../lib/team-status.mjs";

export function createScorePreflight({ dbRun, db, logger }) {
  const scoreTeamPreflight = createTeamPreflight({ db, dbRun, logger });

  function validateKey(key, label) {
    if (!key || typeof key !== "string" || key.trim() === "") return `${label}이(가) 비어있습니다.`;
    if (key.length > 50) return `${label}이(가) 너무 깁니다.`;
    return null;
  }

  return { scoreTeamPreflight, validateKey };
}
