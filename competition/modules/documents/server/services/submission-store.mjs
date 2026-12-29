import fs from "node:fs";
import path from "node:path";
import { revalidateSubmission } from "./submission-access.mjs";

export function createSubmissionStore({ db, dbRun, logger, options, submissionUploadDir, rmDir }) {
  function commit({ req, expected, startTime, submittedTime, tmpDir, filesInfo, totalSize }) {
    const { session, mapping: team } = expected;
    const canonicalTeamId = team.team_id;
    const isLate = session.late_end_at && submittedTime > session.end_at ? 1 : 0;
    const disposition = {};
    const result = dbRun(() => db.transaction(() => {
      const audit = revalidateSubmission(
        db, options.teamStore, req.user.email, expected, startTime, submittedTime,
      );
      if (audit) return { rejected: true, audit };

      // attempt_no는 같은 (session, team)의 누적 최대치 + 1. retention으로 삭제되어도 최신 row가 살아남으므로 단조 증가.
      const prevAttempt = db
        .prepare(
          "SELECT MAX(attempt_no) AS m FROM submission WHERE session_id = ? AND team_num = ?",
        )
        .get(session.id, team.team_num);
      const attemptNo = (prevAttempt?.m || 0) + 1;

      // 새 제출 INSERT
      const subResult = db
        .prepare(
          "INSERT INTO submission (session_id, team_num, team_id, submitted_by, started_at, submitted_at, total_size, is_late, attempt_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          session.id,
          team.team_num,
          canonicalTeamId,
          req.user.email,
          startTime,
          submittedTime,
          totalSize,
          isLate,
          attemptNo,
        );
      const newSubId = subResult.lastInsertRowid;
      const storageDir = path.join(
        String(session.id),
        `team-${canonicalTeamId}`,
        String(newSubId),
      );
      db.prepare("UPDATE submission SET storage_dir = ? WHERE id = ?").run(
        storageDir,
        newSubId,
      );

      // 파일 메타데이터 INSERT
      const fileStmt = db.prepare(
        "INSERT INTO submission_file (submission_id, original_name, stored_name, size, mime_type, text_charset) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const f of filesInfo) {
        fileStmt.run(
          newSubId,
          f.original_name,
          f.stored_name,
          f.size,
          f.mime_type,
          f.text_charset,
        );
      }

      // Establish the bytes at their final path before the metadata commit.
      // A crash after this rename rolls the SQLite transaction back and leaves
      // only an orphan directory, which startup cleanup removes. The inverse
      // state (committed references to bytes still under _tmp) is impossible.
      const finalDir = submissionUploadDir({
        id: newSubId,
        session_id: session.id,
        team_num: team.team_num,
        storage_dir: storageDir,
      });
      try {
        fs.mkdirSync(path.dirname(finalDir), { recursive: true });
        fs.renameSync(tmpDir, finalDir);
        disposition.movedFinalDir = finalDir;
        options.afterSubmissionFilesMoved?.({
          submissionId: Number(newSubId),
          finalDir,
          storageDir,
        });
      } catch (error) {
        disposition.fileMoveError = error;
        throw error;
      }

      // 최신 2개를 제외한 오래된 제출 조회
      const toDelete = db
        .prepare(
          "SELECT id, session_id, team_num, storage_dir FROM submission WHERE session_id = ? AND team_num = ? ORDER BY id DESC LIMIT -1 OFFSET 2",
        )
        .all(session.id, team.team_num);

      return {
        id: newSubId,
        submitted_at: submittedTime,
        is_late: isLate,
        total_size: totalSize,
        storage_dir: storageDir,
        toDelete,
      };
    })());

    if (!result.success && disposition.movedFinalDir) rmDir(disposition.movedFinalDir, { req });
    return { ...result, fileMoveError: disposition.fileMoveError };
  }

  function prune(req, sessionName, expired) {
    for (const oldSubmission of expired) {
      let metadataDeleted = false;
      try {
        const deleted = db.prepare("DELETE FROM submission WHERE id = ?").run(oldSubmission.id);
        if (deleted.changes !== 1) {
          throw new Error(`expected one deleted submission row, got ${deleted.changes}`);
        }
        metadataDeleted = true;
      } catch (e) {
        logger.warn(
          req,
          "submission.retention_cleanup",
          {
            error: e.message,
            submission_id: oldSubmission.id,
            storage_dir: oldSubmission.storage_dir,
            file_preserved: true,
          },
          sessionName,
        );
      }
      if (metadataDeleted) {
        const fileCleanup = rmDir(submissionUploadDir(oldSubmission), { logFailure: false });
        const detail = {
          submission_id: oldSubmission.id,
          storage_dir: oldSubmission.storage_dir,
          metadata_deleted: true,
          file_removed: fileCleanup.removed,
          ...(fileCleanup.error ? { error: fileCleanup.error } : {}),
        };
        if (fileCleanup.removed)
          logger.log(req, "submission.retention_cleanup", detail, sessionName);
        else logger.warn(req, "submission.retention_cleanup", detail, sessionName);
      }
    }
  }

  return { commit, prune };
}
