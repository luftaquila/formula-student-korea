import { validateYear } from "../../../../../shared/common/validation.mjs";

import { studentAccessError, studentSession } from "../services/submission-access.mjs";

export function registerSessionsRoutes({ app, db, logger }) {
  /* ============================================
   학생 API
   ============================================ */

  // GET /api/sessions - 내 팀에 열린 세션 목록
  app.get("/api/sessions", (req, res) => {
    // Students may be mapped in both the current and next year; the client offers
    // these years so a newer mapping never hides an older year's open sessions.
    const filter = req.query.year === undefined ? null : validateYear(req.query.year);
    if (filter && !filter.valid) return res.status(400).send(filter.error);
    const years = db
      .prepare("SELECT DISTINCT year FROM student_team WHERE email = ? ORDER BY year DESC")
      .all(req.user.email)
      .map((row) => row.year);
    let team;
    if (filter) {
      team = db
        .prepare("SELECT team_num, year FROM student_team WHERE email = ? AND year = ?")
        .get(req.user.email, filter.value);
    } else {
      team = db
        .prepare(
          "SELECT team_num, year FROM student_team WHERE email = ? ORDER BY year DESC LIMIT 1",
        )
        .get(req.user.email);
    }
    if (!team) return res.json({ team: null, years, sessions: [] });

    const rows = db
      .prepare(
        `
    SELECT s.*, st.team_num AS target,
      sub.id AS sub_id, sub.submitted_at AS sub_submitted_at, sub.is_late AS sub_is_late
    FROM session s
    JOIN session_team st ON st.session_id = s.id AND st.team_num = ?
    LEFT JOIN (
      SELECT session_id, team_num, id, submitted_at, is_late,
        ROW_NUMBER() OVER (PARTITION BY session_id, team_num ORDER BY id DESC) AS rn
      FROM submission
    ) sub ON sub.session_id = s.id AND sub.team_num = ? AND sub.rn = 1
    WHERE s.year = ?
    ORDER BY s.end_at ASC
  `,
      )
      .all(team.team_num, team.team_num, team.year);

    const result = rows.map(({ sub_id, sub_submitted_at, sub_is_late, ...s }) => ({
      ...s,
      submission: sub_id
        ? { id: sub_id, submitted_at: sub_submitted_at, is_late: sub_is_late }
        : null,
    }));

    res.json({ team, years, sessions: result });
  });

  // GET /api/sessions/:id - 세션 상세
  app.get("/api/sessions/:id", (req, res) => {
    const scope = studentSession(db, Number(req.params.id), req.user.email);
    const { session, team } = scope;
    if (!session) return res.status(404).send("세션을 찾을 수 없습니다.");
    const error = studentAccessError(scope);
    if (error) {
      logger.warn(req, "session.view", { error, session_id: session.id, year: session.year }, session.name);
      return res.status(403).send("대상 팀이 아닙니다.");
    }

    // 최신 제출
    const sub = db
      .prepare(
        `
    SELECT id, submitted_at, total_size, is_late FROM submission
    WHERE session_id = ? AND team_num = ?
    ORDER BY id DESC LIMIT 1
  `,
      )
      .get(session.id, team.team_num);

    let files = [];
    if (sub) {
      files = db
        .prepare(
          "SELECT id, original_name, size, mime_type FROM submission_file WHERE submission_id = ?",
        )
        .all(sub.id);
    }

    res.json({ session, team_num: team.team_num, submission: sub || null, files });
  });
}
