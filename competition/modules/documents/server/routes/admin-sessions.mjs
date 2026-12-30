import { validateYear } from "../../../../../shared/common/validation.mjs";
import path from "path";
import { sessionPolicy } from "../services/session-policy.mjs";

export function registerAdminSessionsRoutes({
  app,
  write,
  db,
  normalizeTimestamp,
  dbRun,
  logger,
  scheduleSessionNotifications,
  auditedLookup,
  submissionUploadDir,
  rmDir,
  logCleanupFailures,
  UPLOADS_DIR,
}) {
  /* ============================================
   Chief/Admin API
   ============================================ */

  // GET /api/admin/sessions - 전체 세션 목록
  app.get("/api/admin/sessions", (req, res) => {
    const filter = req.query.year ? validateYear(req.query.year) : null;
    if (filter && !filter.valid) return res.status(400).send(filter.error);
    const year = filter?.value;
    const sessions = year
      ? db.prepare("SELECT * FROM session WHERE year = ? ORDER BY created_at DESC").all(year)
      : db.prepare("SELECT * FROM session ORDER BY created_at DESC").all();
    res.json(sessions);
  });

  // 제출 대상 중 미제출 팀은 null로 표시하고, 대상이 아닌 팀은 제외한다.
  app.get("/api/admin/sessions/summary", (req, res) => {
    const year = validateYear(req.query.year);
    if (!year.valid) return res.status(400).send(year.error);
    const result = auditedLookup(req, res, {
      action: "session.summary",
      target: String(year.value),
      phase: "summary_lookup",
      message: "서류 제출 현황을 조회할 수 없습니다.",
      lookup: () => db.prepare(`
        SELECT s.id, s.name, s.end_at, s.late_end_at, t.team_num, sub.submitted_at, sub.is_late
        FROM session s
        LEFT JOIN session_team t ON t.session_id = s.id
        LEFT JOIN submission sub ON sub.id = (
          SELECT id FROM submission WHERE session_id = s.id AND team_num = t.team_num
          ORDER BY id DESC LIMIT 1
        )
        WHERE s.year = ?
        ORDER BY s.created_at DESC, s.id, t.team_num
      `).all(year.value),
    });
    if (!result.ok) return;
    const summaries = new Map();
    for (const { team_num, submitted_at, is_late, ...session } of result.value) {
      if (!summaries.has(session.id)) summaries.set(session.id, { ...session, teams: {} });
      if (team_num != null) {
        summaries.get(session.id).teams[team_num] = submitted_at == null ? null : { submitted_at, is_late };
      }
    }
    res.json([...summaries.values()]);
  });

  // POST /api/admin/sessions - 세션 생성
  app.post("/api/admin/sessions", write.body, (req, res) => {
    const policy = sessionPolicy(req.body, normalizeTimestamp);
    if (policy.error) return res.status(400).send(policy.error);
    const { name, notice, start: nStart, end: nEnd, late: nLateEnd, teams, maxSize, exts } = policy;
    const yearCheck = validateYear(req.body.year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const numYear = yearCheck.value;

    const txResult = dbRun(() => {
      const tx = db.transaction(() => {
        const result = db
          .prepare(
            "INSERT INTO session (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            name,
            notice,
            nStart,
            nEnd,
            nLateEnd,
            maxSize,
            exts,
            req.user.email,
            numYear,
          );
        const sessionId = result.lastInsertRowid;

        const teamStmt = db.prepare(
          "INSERT INTO session_team (session_id, team_num) VALUES (?, ?)",
        );
        for (const t of teams) teamStmt.run(sessionId, t);
        scheduleSessionNotifications(sessionId, nStart, nEnd);

        return { id: sessionId };
      });
      return tx();
    });

    if (!txResult.success) {
      logger.warn(
        req,
        "session.create",
        { error: txResult.internalError || txResult.error },
        name,
      );
      return res.status(txResult.status).send(txResult.error);
    }
    logger.log(
      req,
      "session.create",
      {
        year: numYear,
        start_at: nStart,
        end_at: nEnd,
        late_end_at: nLateEnd || undefined,
        max_file_size: maxSize,
        allowed_extensions: exts,
        teams: teams.length,
      },
      name,
    );
    res.status(201).json(txResult.result);
  });

  function sessionTeams(id) {
    return db.prepare("SELECT team_num, team_id FROM session_team WHERE session_id = ? ORDER BY team_num").all(id);
  }

  // PUT /api/admin/sessions/:id - 세션 수정
  app.put("/api/admin/sessions/:id", write.stored("session"), (req, res) => {
    const id = Number(req.params.id);
    const preflight = auditedLookup(req, res, {
      action: "session.update",
      target: `session:${id}`,
      phase: "session_preflight",
      message: "세션을 확인할 수 없습니다.",
      lookup: () => db.prepare("SELECT * FROM session WHERE id = ?").get(id),
    });
    if (!preflight.ok) return;
    const session = preflight.value;
    if (!session) {
      logger.warn(
        req,
        "session.update",
        {
          error: "session_not_found",
          reason: "session_not_found",
          phase: "session_preflight",
          session_id: id,
        },
        `session:${id}`,
      );
      return res.status(404).send("세션을 찾을 수 없습니다.");
    }

    const policy = sessionPolicy(req.body, normalizeTimestamp);
    if (policy.error) return res.status(400).send(policy.error);
    const { name, notice, start: nStart, end: nEnd, late: nLateEnd, teams, maxSize, exts } = policy;

    const { expectedTeams } = req.body;
    const txResult = dbRun(() => {
      const tx = db.transaction(() => {
        const current = sessionTeams(id);
        const kept = new Set(teams);
        const removed = current.filter(t => !kept.has(t.team_num));
        if (expectedTeams !== undefined || removed.length) {
          if (!expectedTeams || Object.keys(expectedTeams).length !== current.length ||
              current.some(t => expectedTeams[t.team_num]?.team_id !== t.team_id)) {
            return { conflict: "session_teams_changed" };
          }
        }

        // Each upload creates a new ID. Only submissions about to be deleted need confirmation.
        const removedSubmissions = [];
        for (const { team_num } of removed) {
          const subs = db.prepare(
            "SELECT id, session_id, team_num, storage_dir FROM submission WHERE session_id = ? AND team_num = ? ORDER BY id DESC",
          ).all(id, team_num);
          if ((subs[0]?.id ?? null) !== expectedTeams[team_num].submission_id) {
            return { conflict: "submission_changed", team_num };
          }
          removedSubmissions.push(...subs);
        }

        db.prepare(
          "UPDATE session SET name = ?, notice = ?, start_at = ?, end_at = ?, late_end_at = ?, max_file_size = ?, allowed_extensions = ? WHERE id = ?",
        ).run(name, notice, nStart, nEnd, nLateEnd, maxSize, exts, id);

        for (const sub of removedSubmissions) db.prepare("DELETE FROM submission WHERE id = ?").run(sub.id);
        db.prepare("DELETE FROM session_team WHERE session_id = ?").run(id);
        const teamStmt = db.prepare(
          "INSERT INTO session_team (session_id, team_num) VALUES (?, ?)",
        );
        for (const t of teams) teamStmt.run(id, t);
        scheduleSessionNotifications(id, nStart, nEnd);
        return { oldTeams: current.map(t => t.team_num), removedSubmissions };
      });
      return tx();
    });

    if (!txResult.success) {
      logger.warn(
        req,
        "session.update",
        { error: txResult.internalError || txResult.error },
        name,
      );
      return res.status(txResult.status).send(txResult.error);
    }

    const { conflict, team_num, oldTeams, removedSubmissions } = txResult.result;
    if (conflict) {
      logger.warn(req, "session.update", { error: conflict, session_id: id, team_num }, name);
      return res.status(409).send("대상 팀 또는 제출물이 변경되었습니다. 새로고침 후 다시 확인하세요.");
    }

    // 트랜잭션 성공 후 디스크 파일 정리
    const cleanup = removedSubmissions.map((submission) => {
      const directory = submissionUploadDir(submission);
      return {
        submission_id: submission.id,
        team_num: submission.team_num,
        storage_dir: submission.storage_dir,
        directory,
        ...rmDir(directory, { logFailure: false }),
      };
    });
    const auditDetail = {
      session_id: id,
      year: session.year,
      before_teams: oldTeams,
      after_teams: [...teams].sort((a, b) => a - b),
      deleted_submissions: removedSubmissions.map((submission) => ({
        id: submission.id,
        team_num: submission.team_num,
        storage_dir: submission.storage_dir,
      })),
      file_cleanup: cleanup,
    };
    logger.log(req, "session.update", auditDetail, name);
    logCleanupFailures(
      req,
      "session.update",
      name,
      {
        session_id: id,
        year: session.year,
        before_teams: oldTeams,
        after_teams: auditDetail.after_teams,
      },
      cleanup,
    );
    res.status(200).send();
  });

  // DELETE /api/admin/sessions/:id - 세션 삭제
  app.delete("/api/admin/sessions/:id", write.stored("session"), (req, res) => {
    const id = Number(req.params.id);
    const preflight = auditedLookup(req, res, {
      action: "session.delete",
      target: `session:${id}`,
      phase: "session_preflight",
      message: "세션을 확인할 수 없습니다.",
      lookup: () => {
        const session = db.prepare("SELECT * FROM session WHERE id = ?").get(id);
        const submissions = session
          ? db
              .prepare(
                "SELECT id, session_id, team_num, storage_dir FROM submission WHERE session_id = ? ORDER BY id",
              )
              .all(id)
          : [];
        return { session, submissions };
      },
    });
    if (!preflight.ok) return;
    const { session, submissions } = preflight.value;
    if (!session) {
      logger.warn(
        req,
        "session.delete",
        {
          error: "session_not_found",
          reason: "session_not_found",
          phase: "session_preflight",
          session_id: id,
        },
        `session:${id}`,
      );
      return res.status(404).send("세션을 찾을 수 없습니다.");
    }

    const txResult = dbRun(() => {
      db.prepare("DELETE FROM session WHERE id = ?").run(id);
    });

    if (!txResult.success) {
      logger.warn(
        req,
        "session.delete",
        { error: txResult.internalError || txResult.error },
        session.name,
      );
      return res.status(txResult.status).send(txResult.error);
    }

    const directory = path.join(UPLOADS_DIR, String(id));
    const cleanup = [{ directory, ...rmDir(directory, { logFailure: false }) }];
    const auditDetail = {
      id,
      year: session.year,
      deleted_submissions: submissions.map((submission) => ({
        id: submission.id,
        team_num: submission.team_num,
        storage_dir: submission.storage_dir,
      })),
      file_cleanup: cleanup,
    };
    logger.log(req, "session.delete", auditDetail, session.name);
    logCleanupFailures(
      req,
      "session.delete",
      session.name,
      { session_id: id, year: session.year },
      cleanup,
    );

    res.status(200).send();
  });

  // GET /api/admin/sessions/:id/status - 팀별 제출 현황
  app.get("/api/admin/sessions/:id/status", (req, res) => {
    const id = Number(req.params.id);
    const session = db.prepare("SELECT * FROM session WHERE id = ?").get(id);
    if (!session) return res.status(404).send("세션을 찾을 수 없습니다.");

    const teams = sessionTeams(id);

    const submissions = db
      .prepare(
        `
    SELECT id, team_num, submitted_at, total_size, is_late, submitted_by, attempt_no, rn
    FROM (
      SELECT s.id, s.team_num, s.submitted_at, s.total_size, s.is_late, s.submitted_by, s.attempt_no,
             ROW_NUMBER() OVER (PARTITION BY s.team_num ORDER BY s.id DESC) AS rn
      FROM submission s
      WHERE s.session_id = ?
    )
    WHERE rn <= 2
    ORDER BY team_num, rn
  `,
      )
      .all(id);
    const submissionsByTeam = new Map();
    for (const sub of submissions) {
      const list = submissionsByTeam.get(sub.team_num) || [];
      list.push(sub);
      submissionsByTeam.set(sub.team_num, list);
    }

    const filesBySubmission = new Map();
    if (submissions.length > 0) {
      const placeholders = submissions.map(() => "?").join(",");
      const files = db
        .prepare(
          `
      SELECT submission_id, id, original_name, size, mime_type
      FROM submission_file
      WHERE submission_id IN (${placeholders})
      ORDER BY id
    `,
        )
        .all(...submissions.map((s) => s.id));
      for (const file of files) {
        const list = filesBySubmission.get(file.submission_id) || [];
        list.push({
          id: file.id,
          original_name: file.original_name,
          size: file.size,
          mime_type: file.mime_type,
        });
        filesBySubmission.set(file.submission_id, list);
      }
    }

    const status = teams.map((t) => {
      const subs = submissionsByTeam.get(t.team_num) || [];
      const sub = subs[0] ? (({ team_num, rn, ...rest }) => rest)(subs[0]) : null;
      const files = sub ? filesBySubmission.get(sub.id) || [] : [];
      const prevSub = subs[1] ? (({ team_num, rn, ...rest }) => rest)(subs[1]) : null;
      const prevFiles = prevSub ? filesBySubmission.get(prevSub.id) || [] : [];
      // 백필 누락 등으로 attempt_no가 0이면 최소 1로 보정 (sub이 존재하니 최소 1회 제출은 있음)
      const submissionCount = sub ? sub.attempt_no || 1 : 0;
      return {
        team_num: t.team_num,
        team_id: t.team_id,
        submission: sub,
        files,
        prevSubmission: prevSub,
        prevFiles,
        submissionCount,
      };
    });

    res.json({ session, status });
  });
}
