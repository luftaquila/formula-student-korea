import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  studentSession, studentAccessError, submissionSnapshot, validSubmissionTeam,
} from "../services/submission-access.mjs";
import { receiveSubmission } from "../services/submission-stream.mjs";
import { createSubmissionStore } from "../services/submission-store.mjs";

export function registerSubmissionsRoutes(deps) {
  const { app, write, auditedLookup, db, logger, options, now, readTMP_DIR, rmDir } = deps;
  const store = createSubmissionStore(deps);

  app.post("/api/sessions/:id/submit", write.stored("session"), async (req, res) => {
    const sessionId = Number(req.params.id);
    const preflight = auditedLookup(req, res, {
      action: "submission.create",
      target: `session:${sessionId}`,
      phase: "submission_preflight",
      message: "제출 대상을 확인할 수 없습니다.",
      lookup: () => studentSession(db, sessionId, req.user.email),
    });
    if (!preflight.ok) return;
    const { session, team } = preflight.value;
    const context = { session_id: sessionId, year: session?.year, team_num: team?.team_num };
    function reject(status, message, reason, detail = {}) {
      logger.warn(req, "submission.create", {
        ...context, error: reason, reason, ...detail,
      }, session?.name ?? `session:${sessionId}`);
      if (!res.destroyed && !res.headersSent) res.status(status).send(message);
    }

    const denied = studentAccessError(preflight.value);
    if (!session) return reject(404, "세션을 찾을 수 없습니다.", denied, { phase: "submission_preflight" });
    if (denied) return reject(403, "대상 팀이 아닙니다.", denied);

    let expected;
    try {
      expected = submissionSnapshot(preflight.value, options.teamStore);
    } catch (error) {
      logger.warn(req, "submission.create", {
        ...context, error: error.message, phase: "canonical_team_lookup",
      }, session.name);
      return res.status(500).send("팀 기준 정보를 확인할 수 없습니다.");
    }
    if (!validSubmissionTeam(expected)) {
      return reject(409, "팀 기준 정보를 찾을 수 없습니다.", "missing_canonical_team_id");
    }
    context.team_id = expected.mapping.team_id;
    const startTime = now();
    const deadline = session.late_end_at || session.end_at;
    if (startTime < session.start_at) {
      return reject(400, "제출 기간이 아닙니다.", "submission_not_open", {
        phase: "submission_window", started_at: startTime, opens_at: session.start_at,
      });
    }
    if (startTime > deadline) {
      return reject(400, "제출 기간이 종료되었습니다.", "submission_closed", {
        phase: "submission_window", started_at: startTime, closes_at: deadline,
      });
    }

    const tmpDir = path.join(readTMP_DIR(), randomUUID());
    let committed = false;
    try {
      let upload;
      try {
        upload = await receiveSubmission(req, tmpDir, session, deps);
      } catch (error) {
        return reject(error.status || 500, error.detail ? error.message : "파일 저장 중 오류가 발생했습니다.",
          error.detail?.error || error.message, error.detail ?? { phase: "multipart_read" });
      }
      if (res.destroyed || req.aborted) return reject(400, "업로드가 중단되었습니다.", "upload_aborted");
      const submittedTime = now();
      if (submittedTime > deadline) {
        return reject(400, "업로드 완료 시간이 제출 마감을 초과했습니다.", "upload_past_deadline", {
          started_at: startTime, submitted_at: submittedTime, deadline,
        });
      }

      try {
        options.beforeSubmissionMetadataCommit?.({
          sessionId, teamId: context.team_id, teamNum: team.team_num,
        });
      } catch (error) {
        return reject(500, "제출 정보를 확인하는 도중 오류가 발생했습니다.", error.message, {
          phase: "metadata_revalidation_hook",
        });
      }
      const outcome = store.commit({ req, expected, startTime, submittedTime, tmpDir, ...upload });
      if (!outcome.success) {
        const { fileMoveError, internalError, error, status } = outcome;
        return reject(status, fileMoveError ? "파일 저장에 실패했습니다." : error,
          fileMoveError?.message || internalError || error, {
            phase: fileMoveError ? "file_move" : "metadata_commit",
          });
      }
      if (outcome.result.rejected) {
        const { audit } = outcome.result;
        return reject(409, "제출 대상, 기간 또는 파일 정책이 변경되었습니다. 다시 시도하세요.", audit.error, audit);
      }
      committed = true;
      const { toDelete, storage_dir, ...result } = outcome.result;
      store.prune(req, session.name, toDelete);
      const { mimeMismatches, filesInfo, totalSize } = upload;
      if (mimeMismatches.length) {
        logger.warn(req, "submission.create", {
          ...context, warning: "mime_mismatch", files: mimeMismatches.slice(0, 10), total: mimeMismatches.length,
        }, session.name);
      }
      logger.log(req, "submission.create", {
        ...context, files: filesInfo.length, size: totalSize, is_late: result.is_late,
        started_at: startTime, submitted_at: submittedTime,
      }, session.name);
      res.json(result);
    } finally {
      if (!committed) rmDir(tmpDir, { req });
    }
  });
}
