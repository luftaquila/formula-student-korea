export function registerPenaltiesRoutes({
  app,
  write,
  currentYear,
  dbRun,
  db,
  readInspectionTeam,
  requestTeamActivity,
  queueCommands,
  logger,
  broadcastChanges,
  broadcastPenalties,
}) {
  // GET /api/admin/penalties - 현재 연도에 적용 중인 취소 페널티 조회
  app.get("/api/admin/penalties", (req, res) => {
    const year = currentYear();
    const now = Date.now();
    const result = dbRun(() =>
      db
        .prepare(
          `
      SELECT
        cp.num,
        cp.inspection,
        i.name AS inspection_name,
        cp.until,
        CASE WHEN cp.phone IS NOT NULL AND cp.queue_timestamp IS NOT NULL THEN 1 ELSE 0 END AS can_restore
      FROM cancel_penalty cp
      JOIN inspection i ON i.type = cp.inspection
      WHERE cp.year = ? AND cp.until > ?
        AND NOT EXISTS (
          SELECT 1 FROM competition_inactive_team s
          WHERE s.year = cp.year AND s.team_num = cp.num
        )
      ORDER BY cp.until ASC, cp.num ASC, cp.inspection ASC
    `,
        )
        .all(year, now),
    );

    if (!result.success) return logger.dbFailure(req, res, result, "penalty.list", String(year), { year });

    res.json(result.result);
  });

  // POST /api/admin/penalties/:type/:num/restore - 페널티 해제 후 취소 전 순번 복구
  app.post("/api/admin/penalties/:type/:num/restore", write.current, (req, res) => {
    const team = readInspectionTeam(req, res, req.params.num);
    if (!team) return;
    const { type, num } = team;
    const year = currentYear();
    const activity = requestTeamActivity(req, res, { action: "penalty.restore", num, year });
    if (!activity.ok) return;
    const result = dbRun(() => queueCommands.restore({ type, num, year, active: activity.active }));
    if (!result.success) {
      return logger.dbFailure(req, res, result, "penalty.restore", `#${num}`, { inspection: type, year });
    }

    logger.log(
      req,
      "penalty.restore",
      {
        inspection: type,
        year,
        queueTimestamp: result.result.queueTimestamp,
      },
      `#${num}`,
    );
    broadcastChanges(result.result);
    res.status(200).send();
  });

  // DELETE /api/admin/penalties/:type/:num - 적용 중인 취소 페널티 해제
  app.delete("/api/admin/penalties/:type/:num", write.current, (req, res) => {
    const team = readInspectionTeam(req, res, req.params.num);
    if (!team) return;
    const { type, num } = team;
    const year = currentYear();
    const result = dbRun(() =>
      db
        .prepare(
          `
      DELETE FROM cancel_penalty
      WHERE num = ? AND inspection = ? AND year = ? AND until > ?
    `,
        )
        .run(num, type, year, Date.now()),
    );

    if (!result.success) {
      logger.warn(
        req,
        "penalty.clear",
        { error: result.internalError || result.error, inspection: type, year },
        `#${num}`,
      );
      return res.status(result.status).send(result.error);
    }

    if (!result.result.changes) {
      logger.warn(
        req,
        "penalty.clear",
        { error: "적용 중인 페널티 없음", inspection: type, year },
        `#${num}`,
      );
      return res.status(404).send("적용 중인 페널티가 없습니다.");
    }

    logger.log(req, "penalty.clear", { inspection: type, year }, `#${num}`);
    broadcastPenalties();
    res.status(200).send();
  });
}
