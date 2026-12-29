import { studentAccessError, studentSession } from "../services/submission-access.mjs";

export function registerDownloadsRoutes({ app, db, logger, sendSubmissionFile, archives }) {
  function studentSubmission(req, res, action) {
    const sub = db.prepare("SELECT * FROM submission WHERE id = ?").get(Number(req.params.subId));
    if (!sub) {
      res.status(404).send("제출을 찾을 수 없습니다.");
      return null;
    }
    const scope = studentSession(db, sub.session_id, req.user.email);
    const error = studentAccessError(scope, sub);
    if (error) {
      logger.warn(req, action, {
        error, sub_id: sub.id, session_id: sub.session_id, year: scope.session?.year,
        sub_team: sub.team_num, my_team: scope.team?.team_num,
      }, `#${sub.team_num}`);
      res.status(403).send(scope.team ? "권한이 없습니다." : "팀이 등록되지 않았습니다.");
      return null;
    }
    return { ...sub, session_year: scope.session.year, session_name: scope.session.name };
  }

  // GET /api/submissions/:subId/files/:fileId - 파일 다운로드
  app.get("/api/submissions/:subId/files/:fileId", async (req, res) => {
    const sub = studentSubmission(req, res, "file.download");
    if (!sub) return;

    return sendSubmissionFile(req, res, sub);
  });

  // GET /api/submissions/:subId/zip - 본인 제출 파일 전체 압축 다운로드
  app.get("/api/submissions/:subId/zip", async (req, res) => {
    const sub = studentSubmission(req, res, "file.zip");
    if (!sub) return;

    return archives.submissionZip(req, res, sub);
  });
}
