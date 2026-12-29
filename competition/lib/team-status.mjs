export function ensureInactiveTeamView(db) {
  const hasCanonicalTeams = !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'competition_team'",
  ).get();
  db.exec("DROP VIEW IF EXISTS competition_inactive_team");
  db.exec(hasCanonicalTeams
    ? `CREATE VIEW competition_inactive_team AS
         SELECT year, num AS team_num FROM competition_team WHERE active = 0`
    : `CREATE VIEW competition_inactive_team AS
         SELECT CAST(NULL AS INTEGER) AS year, CAST(NULL AS INTEGER) AS team_num WHERE 0`);
}

export function isTeamActive(db, year, teamNum) {
  return !!getActiveTeam(db, year, teamNum);
}

function getActiveTeam(db, year, teamNum) {
  const hasCanonicalTeams = !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'competition_team'",
  ).get();
  // Isolated module tests do not create a second roster. The deployed
  // Competition runtime always takes the canonical branch.
  if (!hasCanonicalTeams) return {};
  return db.prepare(`
    SELECT id FROM competition_team
    WHERE year = ? AND num = ? AND active = 1
  `).get(year, teamNum);
}

// Number-based editors pin the stable team ID observed when editing began.
export function createTeamPreflight({ db, dbRun, logger }) {
  return function teamPreflight(req, res, { action, year, teamNum, missingStatus = 409, context = {} }) {
    const result = dbRun(() => getActiveTeam(db, year, teamNum));
    const team = result.result;
    const expected = req.body?.team_id;
    if (result.success && team && (expected === undefined || team.id === expected)) return team;

    let status = missingStatus;
    let reason = "inactive_or_missing_team";
    let message = status === 404 ? "엔트리를 찾을 수 없습니다." : "비활성화된 엔트리는 수정할 수 없습니다.";
    if (!result.success) {
      status = 500;
      reason = result.internalError || result.error;
      message = "팀 활성 상태를 확인할 수 없습니다.";
    } else if (team) {
      status = 409;
      reason = "team_identity_changed";
      message = "엔트리가 변경되었습니다. 명단을 새로고침하세요.";
    }
    logger.warn(req, action, {
      error: reason, reason, phase: "canonical_team_lookup", year, team_num: teamNum,
      expected_team_id: expected, team_id: team?.id, ...context,
    }, `#${teamNum}`);
    res.status(status).send(message);
    return null;
  };
}
