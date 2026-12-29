import { competitionYearBounds } from "../../../../../shared/common/competition-year.mjs";
import { validateEntryNum } from "../../../../../shared/common/validation.mjs";

function timeBound(value) {
  if (value === undefined) return null;
  return typeof value === "string" && /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : NaN;
}

// 합계에는 구간 안에서 시작하고 끝난 점유만 포함한다. 타임라인은 겹치는 세션의
// 입차와 출차를 따로 표시하므로 아직 출차하지 않은 세션도 포함한다.
function statisticsFilters({ year, inspection, from, to }, num) {
  function conditions(table, lower, upper, extra = []) {
    const where = ["year = ?", ...extra];
    const params = [year];
    if (num == null) {
      where.push(`NOT EXISTS (
        SELECT 1 FROM competition_inactive_team s
        WHERE s.year = ${table}.year AND s.team_num = ${table}.num
      )`);
    } else {
      where.push("num = ?");
      params.push(num);
    }
    if (inspection) {
      where.push("inspection = ?");
      params.push(inspection);
    }
    if (from != null) {
      where.push(lower);
      params.push(from);
    }
    if (to != null) {
      where.push(upper);
      params.push(to);
    }
    return { where: `WHERE ${where.join(" AND ")}`, params };
  }
  return {
    events: conditions("queue_log", "timestamp >= ?", "timestamp <= ?"),
    completed: conditions("booth_log", "entered_at >= ?", "exited_at <= ?", ["exited_at IS NOT NULL"]),
    overlapping: conditions("booth_log", "(exited_at IS NULL OR exited_at >= ?)", "entered_at <= ?"),
    inRange: (ts) => ts != null && (from == null || ts >= from) && (to == null || ts <= to),
  };
}

export function registerStatisticsRoutes({
  app,
  logger,
  parseYearQuery,
  dbRun,
  db,
  validateInspection,
  requestTeamActivity,
}) {
  /* ============================================
   API 라우트: Admin - 통계
   ============================================ */

  // GET /api/admin/stats/timerange - 특정 연도의 로그 시간 범위 조회
  app.get("/api/admin/stats/timerange", (req, res) => {
    const year = parseYearQuery(req.query.year);
    if (year == null) return res.status(400).send("올바르지 않은 연도입니다.");
    const { from: yearStart, to: yearEnd } = competitionYearBounds(year);

    const result = dbRun(() => {
      const q = db
        .prepare(
          `SELECT MIN(timestamp) as minTs, MAX(timestamp) as maxTs FROM queue_log
       WHERE year = ? AND timestamp >= ? AND timestamp <= ?
         AND NOT EXISTS (
           SELECT 1 FROM competition_inactive_team s
           WHERE s.year = queue_log.year AND s.team_num = queue_log.num
         )`,
        )
        .get(year, yearStart, yearEnd);
      const b = db
        .prepare(
          `SELECT MIN(entered_at) as minTs, MAX(COALESCE(exited_at, entered_at)) as maxTs FROM booth_log
       WHERE year = ? AND entered_at >= ? AND entered_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM competition_inactive_team s
           WHERE s.year = booth_log.year AND s.team_num = booth_log.num
         )`,
        )
        .get(year, yearStart, yearEnd);

      const mins = [q?.minTs, b?.minTs].filter(Boolean);
      const maxs = [q?.maxTs, b?.maxTs].filter(Boolean);

      return {
        from: mins.length ? Math.min(...mins) : null,
        to: maxs.length ? Math.max(...maxs) : null,
      };
    });

    if (!result.success) return logger.dbFailure(req, res, result, "queue.stats_timerange", String(year), { year });

    res.json(result.result);
  });

  function readScope(query, res) {
    const year = parseYearQuery(query.year);
    const { inspection } = query;
    const from = timeBound(query.from);
    const to = timeBound(query.to);
    if (year == null) {
      res.status(400).send("올바르지 않은 연도입니다.");
    } else if (inspection && (typeof inspection !== "string" || !validateInspection(inspection).valid)) {
      res.status(400).send("검차 종류가 올바르지 않습니다.");
    } else if (Number.isNaN(from) || Number.isNaN(to) || (from != null && to != null && from > to)) {
      res.status(400).send("올바르지 않은 시간 범위입니다.");
    } else {
      return { year, inspection, from, to };
    }
    return null;
  }

  // GET /api/admin/stats - 전체 팀별 통계 조회
  app.get("/api/admin/stats", (req, res) => {
    const scope = readScope(req.query, res);
    if (!scope) return;
    const { year } = scope;
    const { events, completed } = statisticsFilters(scope);

    const result = dbRun(() => {
      const queueStats = db
        .prepare(
          `
      SELECT num,
        SUM(CASE WHEN event = 'register' THEN 1 ELSE 0 END) as registrations,
        SUM(CASE WHEN event = 'cancel' THEN 1 ELSE 0 END) as cancellations,
        SUM(CASE WHEN event = 'enter' THEN 1 ELSE 0 END) as entries
      FROM queue_log
      ${events.where}
      GROUP BY num
    `,
        )
        .all(...events.params);

      const boothStats = db
        .prepare(
          `
      SELECT num, SUM(exited_at - entered_at) as totalOccupyTime
      FROM booth_log
      ${completed.where}
      GROUP BY num
    `,
        )
        .all(...completed.params);

      const statsMap = new Map();
      for (const row of queueStats) {
        statsMap.set(row.num, {
          num: row.num,
          registrations: row.registrations,
          cancellations: row.cancellations,
          entries: row.entries,
          totalOccupyTime: 0,
        });
      }
      for (const row of boothStats) {
        if (statsMap.has(row.num)) {
          statsMap.get(row.num).totalOccupyTime = row.totalOccupyTime;
        } else {
          statsMap.set(row.num, {
            num: row.num,
            registrations: 0,
            cancellations: 0,
            entries: 0,
            totalOccupyTime: row.totalOccupyTime,
          });
        }
      }

      return Array.from(statsMap.values());
    });

    if (!result.success) return logger.dbFailure(req, res, result, "queue.stats", String(year), { year });

    res.json(result.result);
  });

  // GET /api/admin/stats/:num - 팀별 상세 통계 및 타임라인 조회
  app.get("/api/admin/stats/:num", (req, res) => {
    const numValidation = validateEntryNum(req.params.num);
    if (!numValidation.valid) {
      return res.status(400).send(numValidation.error);
    }

    const num = numValidation.value;
    const scope = readScope(req.query, res);
    if (!scope) return;
    const { year } = scope;
    const activity = requestTeamActivity(req, res, { action: "stats.view", num, year });
    if (!activity.ok) return;
    if (!activity.active) return res.status(404).send("엔트리를 찾을 수 없습니다.");
    const { events, completed, overlapping, inRange } = statisticsFilters(scope, num);

    const result = dbRun(() => {
      const queueSummary = db
        .prepare(
          `
      SELECT
        SUM(CASE WHEN event = 'register' THEN 1 ELSE 0 END) as registrations,
        SUM(CASE WHEN event = 'cancel' THEN 1 ELSE 0 END) as cancellations,
        SUM(CASE WHEN event = 'enter' THEN 1 ELSE 0 END) as entries
      FROM queue_log
      ${events.where}
    `,
        )
        .get(...events.params);

      const occupyResult = db
        .prepare(
          `
      SELECT COALESCE(SUM(exited_at - entered_at), 0) as totalOccupyTime
      FROM booth_log
      ${completed.where}
    `,
        )
        .get(...completed.params);

      // Register, cancel, and restore events from queue_log
      const queueEvents = db
        .prepare(
          `
      SELECT event, inspection, timestamp
      FROM queue_log
      ${events.where} AND event IN ('register', 'cancel', 'restore')
      ORDER BY timestamp ASC
    `,
        )
        .all(...events.params)
        .map((row) => ({
          event: row.event,
          inspection: row.inspection,
          timestamp: row.timestamp,
        }));

      // Enter/exit events from booth_log
      const boothLogs = db
        .prepare(
          `
      SELECT inspection, booth_num as boothNum, entered_at as enteredAt, exited_at as exitedAt
      FROM booth_log
      ${overlapping.where}
      ORDER BY entered_at ASC
    `,
        )
        .all(...overlapping.params);

      const boothEvents = [];
      for (const row of boothLogs) {
        if (inRange(row.enteredAt)) {
          boothEvents.push({
            event: "enter",
            inspection: row.inspection,
            boothNum: row.boothNum,
            timestamp: row.enteredAt,
          });
        }
        if (inRange(row.exitedAt)) {
          boothEvents.push({
            event: "exit",
            inspection: row.inspection,
            boothNum: row.boothNum,
            timestamp: row.exitedAt,
            duration: row.exitedAt - row.enteredAt,
          });
        }
      }

      const timeline = [...queueEvents, ...boothEvents].sort((a, b) => a.timestamp - b.timestamp);

      return {
        summary: {
          registrations: queueSummary.registrations || 0,
          cancellations: queueSummary.cancellations || 0,
          entries: queueSummary.entries || 0,
          totalOccupyTime: occupyResult.totalOccupyTime,
        },
        timeline,
      };
    });

    if (!result.success) return logger.dbFailure(req, res, result, "queue.team_stats", String(num), { year, num });

    res.json(result.result);
  });
}
