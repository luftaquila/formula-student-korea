import { fetchInternalUsers } from "../../../../../shared/server/auth-client.mjs";
import { validateYear } from "../../../../../shared/common/validation.mjs";

export function registerStudentsRoutes({ app, write, logger, db, dbRun, teamStore, launchOpenSessionNotification }) {
  // GET /api/admin/students - auth 서비스에서 student 역할 사용자 목록 조회
  app.get("/api/admin/students", async (req, res) => {
    try {
      const users = await fetchInternalUsers();
      const students = users.filter((u) => u.role === "student" && u.active);
      res.json(
        students.map((u) => ({
          email: u.email,
          name: u.name,
          realname: u.realname,
          phone: u.phone,
        })),
      );
    } catch (e) {
      logger.warn(req, "auth.fetch", { error: e.message });
      res.status(502).send("계정 서비스 연결 실패");
    }
  });

  // GET /api/admin/student-teams - 학생-팀 매핑 목록
  app.get("/api/admin/student-teams", (req, res) => {
    const filter = req.query.year ? validateYear(req.query.year) : null;
    if (filter && !filter.valid) return res.status(400).send(filter.error);
    const year = filter?.value;
    const rows = year
      ? db.prepare("SELECT * FROM student_team WHERE year = ? ORDER BY team_num").all(year)
      : db.prepare("SELECT * FROM student_team ORDER BY year DESC, team_num").all();
    res.json(rows);
  });

  // POST /api/admin/student-teams - 학생-팀 매핑 추가
  app.post("/api/admin/student-teams", write.body, (req, res) => {
    const { email, team_num, year } = req.body;
    if (!email?.trim()) return res.status(400).send("이메일을 입력하세요.");
    const numTeam = Number(team_num);
    if (!Number.isInteger(numTeam) || numTeam < 1)
      return res.status(400).send("올바르지 않은 팀 번호입니다.");
    const yearCheck = validateYear(year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const numYear = yearCheck.value;

    const result = dbRun(() =>
      db
        .prepare("INSERT INTO student_team (email, team_num, year) VALUES (?, ?, ?)")
        .run(email.trim().toLowerCase(), numTeam, numYear),
    );

    if (!result.success) {
      if (result.kind === "duplicate") {
        logger.warn(
          req,
          "student_team.create",
          { error: "duplicate", team_num: numTeam, year: numYear },
          email.trim().toLowerCase(),
        );
        return res.status(400).send("이미 등록된 이메일이거나 해당 팀에 이미 학생이 있습니다.");
      }
      logger.warn(
        req,
        "student_team.create",
        { error: result.internalError || result.error },
        email.trim().toLowerCase(),
      );
      return res.status(result.status).send(result.error);
    }

    logger.log(
      req,
      "student_team.create",
      { team_num: Number(team_num), year: Number(year) },
      email.trim().toLowerCase(),
    );
    res
      .status(201)
      .json({ email: email.trim().toLowerCase(), team_num: Number(team_num), year: Number(year) });

    launchOpenSessionNotification(req, email.trim().toLowerCase(), numTeam, numYear);
  });

  // Compare the original owner and stable team identity after the directory read.
  app.put("/api/admin/student-teams", write.body, async (req, res) => {
    const { team_num: num, team_id: teamId } = req.body;
    const yearCheck = validateYear(req.body.year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const year = yearCheck.value;
    const valid = value => value === null || (typeof value === "string" && value.trim());
    if (![num, teamId].every(value => Number.isSafeInteger(value) && value > 0)
        || !valid(req.body.expected_email) || !valid(req.body.email)) {
      return res.status(400).send("팀과 변경 전후의 계정을 확인하세요.");
    }
    const expected = req.body.expected_email?.trim().toLowerCase() ?? null;
    const email = req.body.email?.trim().toLowerCase() ?? null;
    const context = { year, team_num: num, team_id: teamId, before: expected, after: email };
    function reject(status, message, error) {
      logger.warn(req, "student_team.replace", { ...context, error }, `#${num}`);
      return res.status(status).send(message);
    }

    if (email && email !== expected) {
      try {
        const users = await fetchInternalUsers();
        if (!users.some(u => u.email.toLowerCase() === email && u.role === "student" && u.active)) {
          return reject(400, "활성 학생 계정을 선택하세요.", "invalid_student");
        }
      } catch (error) {
        return reject(502, "계정 서비스 연결 실패", error.message);
      }
    }
    const result = dbRun(() => db.transaction(() => {
      const team = teamStore.getByNumber(year, num, { includeInactive: true });
      const current = db.prepare("SELECT email, team_id FROM student_team WHERE team_num = ? AND year = ?")
        .get(num, year);
      if (team?.id !== teamId || (current?.team_id != null && current.team_id !== teamId)
        || (current?.email ?? null) !== expected) return "stale";
      if (email === expected) return "unchanged";
      if (!email) {
        db.prepare("DELETE FROM student_team WHERE year = ? AND team_num = ?").run(year, num);
      } else if (current) {
        db.prepare("UPDATE student_team SET email = ?, team_id = ? WHERE year = ? AND team_num = ?")
          .run(email, teamId, year, num);
      } else {
        db.prepare("INSERT INTO student_team (email, year, team_num, team_id) VALUES (?, ?, ?, ?)")
          .run(email, year, num, teamId);
      }
      return "changed";
    })());
    if (!result.success) {
      if (result.kind === "duplicate") return reject(409, "이미 다른 팀에 등록된 계정입니다.", "duplicate");
      return reject(result.status, result.error, result.internalError || result.error);
    }
    if (result.result === "stale") return reject(409, "팀 또는 담당자가 변경되었습니다. 다시 확인하세요.", "stale_mapping");
    if (result.result === "changed") {
      logger.log(req, "student_team.replace", context, `#${num}`);
      if (email) launchOpenSessionNotification(req, email, num, year);
    }
    res.json({ year, team_num: num, team_id: teamId, email });
  });

  // DELETE /api/admin/student-teams/:email/:year - 학생-팀 매핑 삭제
  app.delete("/api/admin/student-teams/:email/:year", write.parameter, (req, res) => {
    const yearCheck = validateYear(req.params.year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const year = yearCheck.value;
    const email = req.params.email;
    const result = dbRun(() =>
      db.transaction(() => {
        const mapping = db
          .prepare("SELECT team_num FROM student_team WHERE email = ? AND year = ?")
          .get(email, year);
        if (!mapping) return { mapping: null, changes: 0 };
        const deleted = db
          .prepare("DELETE FROM student_team WHERE email = ? AND year = ?")
          .run(email, year);
        return { mapping, changes: deleted.changes };
      })(),
    );
    if (!result.success) {
      logger.warn(
        req,
        "student_team.delete",
        {
          error: result.internalError || result.error,
          reason: result.internalError || result.error,
          phase: "mapping_preflight",
          year,
        },
        email,
      );
      return res.status(result.status).send(result.error);
    }
    if (result.result.changes === 0) {
      logger.warn(
        req,
        "student_team.delete",
        {
          error: "mapping_not_found",
          reason: "mapping_not_found",
          year,
        },
        email,
      );
      return res.status(404).send("매핑을 찾을 수 없습니다.");
    }
    logger.log(
      req,
      "student_team.delete",
      { year, team_num: result.result.mapping.team_num },
      email,
    );
    res.status(200).send();
  });
}
