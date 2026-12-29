import { competitionYearOrNull } from "../../../../../shared/common/competition-year.mjs";
import { enduranceUpdate } from "../store.mjs";

export function registerEnduranceRoutes({
  app,
  write,
  db,
  logger,
  scoreTeamPreflight,
  dbRun,
  broadcastEvent,
}) {
  // GET /api/score/endurance?year=YYYY — 내구 기록 조회
  app.get("/api/score/endurance", (req, res) => {
    const year = competitionYearOrNull(req.query.year);
    if (!year) return res.status(400).send("연도를 지정해야 합니다.");

    const rows = db
      .prepare(
        `
    SELECT e.* FROM score_endurance e
    WHERE e.year = ? AND NOT EXISTS (
      SELECT 1 FROM competition_inactive_team s
      WHERE s.year = e.year AND s.team_num = e.team_num
    )
  `,
      )
      .all(year);
    const result = {};
    for (const row of rows) {
      const {
        year: _year,
        team_num,
        energy_type: _legacyEnergyType,
        energy_dsq_reason: _legacyEnergyDsqReason,
        ...data
      } = row;
      result[team_num] = data;
    }
    res.json(result);
  });

  // PUT /api/score/endurance — 내구 기록 단일 필드 저장
  app.put("/api/score/endurance", write.body, (req, res) => {
    const { year, team_num, field, value } = req.body;
    if (!year || team_num == null || !field) {
      return res.status(400).send("필수 필드가 누락되었습니다.");
    }
    const numYear = competitionYearOrNull(year);
    const numTeamNum = Number(team_num);
    if (numYear == null)
      return res.status(400).send("올바르지 않은 연도입니다.");
    if (!Number.isInteger(numTeamNum) || numTeamNum < 1)
      return res.status(400).send("올바르지 않은 팀 번호입니다.");
    const { sql, value: dbValue, error, reason } = enduranceUpdate(field, value);
    if (error) {
      if (reason) {
        logger.warn(req, "endurance.update", {
          error: reason, reason, year: numYear, field, requested: value,
        }, `#${numTeamNum}`);
      }
      return res.status(400).send(error);
    }
    if (
      !scoreTeamPreflight(req, res, {
        action: "endurance.update",
        year: numYear,
        teamNum: numTeamNum,
        context: { field },
      })
    )
      return;

    let beforeValue = null;
    const result = dbRun(() => {
      db.transaction(() => {
        db.prepare("INSERT OR IGNORE INTO score_endurance (year, team_num) VALUES (?, ?)").run(
          numYear,
          numTeamNum,
        );
        beforeValue =
          db
            .prepare("SELECT * FROM score_endurance WHERE year = ? AND team_num = ?")
            .get(numYear, numTeamNum)?.[field] ?? null;
        db.prepare(sql).run(dbValue, numYear, numTeamNum);
      })();
    });

    if (!result.success) {
      logger.warn(
        req,
        "endurance.update",
        {
          error: result.internalError || result.error,
          year: numYear,
          field,
          before: beforeValue,
          requested: dbValue,
        },
        `#${numTeamNum}`,
      );
      return res.status(result.status).send(result.error);
    }

    logger.log(
      req,
      "endurance.update",
      { year: numYear, field, before: beforeValue, after: dbValue },
      `#${numTeamNum}`,
    );
    broadcastEvent("endurance", { year: numYear, team_num: numTeamNum, field, value: dbValue });

    res.status(200).send();
  });
}
