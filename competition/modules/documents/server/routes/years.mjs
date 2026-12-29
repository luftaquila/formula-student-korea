import { validateYear } from "../../../../../shared/common/validation.mjs";
import path from "path";

export function registerYearsRoutes({
  app,
  write,
  site,
  dbRun,
  db,
  logger,
  UPLOADS_DIR,
  rmDir,
  logCleanupFailures,
  archives,
}) {
  /* ============================================
   Year-level Admin API (연도별 관리)
   ============================================ */

  // DELETE /api/admin/years/:year/files - 연도별 파일 데이터 삭제 (제출 기록 유지)
  app.delete("/api/admin/years/:year/files", write.parameter, (req, res) => {
    const yearCheck = validateYear(req.params.year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const year = yearCheck.value;

    const txResult = dbRun(() => {
      return db.transaction(() => {
        const sessions = db.prepare("SELECT id FROM session WHERE year = ? ORDER BY id").all(year);
        if (sessions.length === 0) return { sessions, fileCount: 0 };
        const sessionIds = sessions.map((s) => s.id);
        const placeholders = sessionIds.map(() => "?").join(",");
        const subIds = db
          .prepare(`SELECT id FROM submission WHERE session_id IN (${placeholders})`)
          .all(...sessionIds)
          .map((s) => s.id);
        let fileCount = 0;
        if (subIds.length) {
          const subPlaceholders = subIds.map(() => "?").join(",");
          fileCount = db
            .prepare(`DELETE FROM submission_file WHERE submission_id IN (${subPlaceholders})`)
            .run(...subIds).changes;
        }
        return { sessions, fileCount };
      })();
    });

    if (!txResult.success) {
      logger.warn(req, "year.purge_files", {
        error: txResult.internalError || txResult.error,
        reason: txResult.internalError || txResult.error,
        phase: "year_purge_preflight",
        year,
      });
      return res.status(txResult.status).send(txResult.error);
    }
    const { sessions, fileCount } = txResult.result;
    if (sessions.length === 0) {
      logger.warn(
        req,
        "year.purge_files",
        {
          error: "year_has_no_sessions",
          reason: "year_has_no_sessions",
          year,
        },
        String(year),
      );
      return res.status(404).send("해당 연도의 세션이 없습니다.");
    }

    // 트랜잭션 성공 후 디스크 파일 삭제
    const cleanup = sessions.map((session) => {
      const directory = path.join(UPLOADS_DIR, String(session.id));
      return { session_id: session.id, directory, ...rmDir(directory, { logFailure: false }) };
    });

    logger.log(req, "year.purge_files", {
      year,
      sessions: sessions.length,
      files: fileCount,
      file_cleanup: cleanup,
    });
    logCleanupFailures(
      req,
      "year.purge_files",
      String(year),
      { year, sessions: sessions.length, files: fileCount },
      cleanup,
    );
    res.json({ sessions: sessions.length, files: fileCount });
  });

  // GET /api/admin/years/:year/archive - 연도별 전체 압축 다운로드
  app.get("/api/admin/years/:year/archive", async (req, res) => {
    const yearCheck = validateYear(req.params.year);
    if (!yearCheck.valid) return res.status(400).send(yearCheck.error);
    const year = yearCheck.value;

    const { count } = db.prepare("SELECT COUNT(*) AS count FROM session WHERE year = ?").get(year);
    if (!count) return res.status(404).send("해당 연도의 세션이 없습니다.");
    return archives.latestZip(req, res, {
      year, sessionCount: count, filename: `${site.shortName}_${year}_documents.zip`,
    });
  });
}
