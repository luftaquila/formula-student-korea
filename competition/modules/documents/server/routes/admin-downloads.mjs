export function registerAdminDownloadsRoutes({ app, db, archives, sendSubmissionFile }) {
  const submission = db.prepare(`
    SELECT sub.*, s.name AS session_name, s.year AS session_year
    FROM submission sub JOIN session s ON s.id = sub.session_id WHERE sub.id = ?
  `);

  // GET /api/admin/sessions/:id/archive - 세션별 전체 압축 다운로드
  app.get("/api/admin/sessions/:id/archive", async (req, res) => {
    const id = Number(req.params.id);
    const session = db.prepare("SELECT * FROM session WHERE id = ?").get(id);
    if (!session) return res.status(404).send("세션을 찾을 수 없습니다.");

    return archives.latestZip(req, res, {
      year: session.year, session, filename: session.name + ".zip",
    });
  });

  // GET /api/admin/submissions/:subId/files/:fileId - 관리자 파일 다운로드
  app.get("/api/admin/submissions/:subId/files/:fileId", async (req, res) => {
    const sub = submission.get(Number(req.params.subId));
    if (!sub) return res.status(404).send("제출을 찾을 수 없습니다.");
    return sendSubmissionFile(req, res, sub, { admin: true });
  });

  // GET /api/admin/submissions/:subId/zip - 제출 파일 전체 압축 다운로드
  app.get("/api/admin/submissions/:subId/zip", async (req, res) => {
    const sub = submission.get(Number(req.params.subId));
    if (!sub) return res.status(404).send("제출을 찾을 수 없습니다.");
    return archives.submissionZip(req, res, sub, { admin: true });
  });
}
