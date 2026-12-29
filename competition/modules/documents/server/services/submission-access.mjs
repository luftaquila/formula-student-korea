import { isDeepStrictEqual } from "node:util";
import { filePolicy } from "./session-policy.mjs";

// Team numbers can be reused across years. Always start from the session.
export function studentSession(db, sessionId, email) {
  const session = db.prepare("SELECT * FROM session WHERE id = ?").get(sessionId);
  const team = session
    ? db.prepare("SELECT * FROM student_team WHERE email = ? AND year = ?").get(email, session.year)
    : null;
  const target = team
    ? db.prepare("SELECT team_num, team_id FROM session_team WHERE session_id = ? AND team_num = ?")
        .get(sessionId, team.team_num)
    : null;
  return { session, team, target };
}

export function studentAccessError({ session, team, target }, submission) {
  if (!session) return "session_not_found";
  if (!team) return "no_team_for_year";
  if (submission && (submission.team_num !== team.team_num ||
      (submission.team_id != null && team.team_id != null && submission.team_id !== team.team_id))) {
    return "wrong_team";
  }
  if (!target || (team.team_id != null && target.team_id != null && target.team_id !== team.team_id)) {
    return "not_target";
  }
  return null;
}

export function submissionSnapshot({ session, team, target }, teamStore) {
  const canonical = team && (team.team_id != null
    ? teamStore?.getById?.(team.team_id)
    : teamStore?.getByNumber?.(session.year, team.team_num, { includeInactive: true }));
  const canonicalTeam = canonical ? {
    id: Number(canonical.id), year: Number(canonical.year ?? session.year),
    team_num: Number(canonical.number ?? canonical.num ?? team.team_num),
    active: canonical.active == null ? null : !!canonical.active,
  } : null;
  const binding = row => row ? { team_id: row.team_id ?? canonicalTeam?.id ?? null, team_num: row.team_num } : null;
  return {
    session: session ? {
      id: session.id, year: session.year, start_at: session.start_at, end_at: session.end_at,
      late_end_at: session.late_end_at, ...filePolicy(session),
    } : null,
    mapping: binding(team),
    canonical_team: canonicalTeam,
    target: binding(target),
  };
}

export function validSubmissionTeam({ session, canonical_team: team, mapping, target }) {
  return !!team && Number.isSafeInteger(team.id) && team.id > 0 && team.year === session.year
    && team.team_num === mapping.team_num && team.id === mapping.team_id
    && team.team_num === target.team_num && team.id === target.team_id;
}

export function revalidateSubmission(db, teamStore, email, expected, startedAt, submittedAt) {
  const { session, mapping } = expected;
  const current = submissionSnapshot(studentSession(db, session.id, email), teamStore);
  if (isDeepStrictEqual(expected, current) &&
      submittedAt >= session.start_at && submittedAt <= (session.late_end_at || session.end_at)) return null;
  return {
    error: "stale_submission_preflight",
    reason: "stale_submission_preflight",
    phase: "metadata_revalidation",
    session_id: session.id,
    year: session.year,
    ...mapping,
    started_at: startedAt,
    submitted_at: submittedAt,
    expected,
    current,
  };
}
