import { controllerDenial } from "../services/control-policy.mjs";
import { EVENT_TYPES, RESULT_STATUSES } from "../../../../../shared/common/constants.js";
import crypto from "node:crypto";
import { RETAIN_EVENTS } from "../constants.mjs";

export function registerWirelessStateRoutes({
  app,
  write,
  rejectMutation,
  runMutationPreflight,
  getSession,
  wirelessActor,
  timingTransaction,
  getRun,
  db,
  resetEngineRun,
  getRecordRow,
  getBoundRecord,
  broadcastEvent,
  getRecordFiles,
  engineSaveRecord,
  logger,
  dbRun,
  getLightState,
  getMapping,
  getLiveTelemetry,
  getBridgeState,
  getSessions,
  getLiveQualityFaults,
  getLastEventId,
}) {
  // POST /api/wireless/status - 현재 선택/런을 DNS·DNF·DSQ로 확정한다.
  // arm 단계와 무관하게 허용하되, 저장된/부분 행이 있으면 같은 행을 갱신해 중복 시도를 만들지 않는다.
  app.post("/api/wireless/status", write.current, (req, res) => {
    const { event_type, status } = req.body || {};
    if (typeof event_type !== "string" || !EVENT_TYPES.includes(event_type)) {
      return rejectMutation(req, res, {
        action: "wireless.status",
        status: 400,
        message: "올바르지 않은 종목입니다.",
        target: typeof event_type === "string" ? event_type : "wireless",
        operation: "classify",
        context: { event_type: event_type ?? null, requested_status: status ?? null },
      });
    }
    if (!RESULT_STATUSES.includes(status)) {
      return rejectMutation(req, res, {
        action: "wireless.status",
        status: 400,
        message: "판정은 DNS, DNF, DSQ 중 하나여야 합니다.",
        target: typeof event_type === "string" ? event_type : "wireless",
        operation: "classify",
        context: { event_type: event_type ?? null, requested_status: status ?? null },
      });
    }
    const sessionPreflight = runMutationPreflight(req, res, {
      action: "wireless.status",
      operation: "classify",
      target: event_type,
      context: { event_type, requested_status: status },
      lookup: () => getSession(event_type),
      failureMessage: "무선 세션 상태를 확인할 수 없습니다.",
    });
    if (!sessionPreflight.ok) return;
    const sess = sessionPreflight.value;
    const denied = controllerDenial(sess, wirelessActor(req));
    if (denied) return rejectMutation(req, res, {
      ...denied, action: "wireless.status", operation: "classify", target: event_type,
      context: { ...denied.context, team: sess.team ?? null, requested_status: status },
    });
    if (!sess?.event_name || !sess?.team) {
      return rejectMutation(req, res, {
        action: "wireless.status",
        status: 400,
        message: "이벤트 이름과 팀을 먼저 선택하세요.",
        target: event_type,
        operation: "classify",
        context: {
          event_type,
          team: sess?.team ?? null,
          event_name: sess?.event_name ?? null,
          requested_status: status,
        },
      });
    }
    const { expectedRunId, expectedTeamId, expectedEventName } = req.body;
    const teamId = sess.team.teamId ?? sess.team.id;
    if (!Number.isSafeInteger(teamId) || expectedTeamId !== teamId ||
        expectedRunId !== sess.run_id || expectedEventName !== sess.event_name) {
      return rejectMutation(req, res, {
        action: "wireless.status", status: 409, target: event_type, operation: "classify",
        message: "시도, 팀 또는 이벤트 이름이 변경되었습니다. 선택을 다시 확인하세요.",
        context: { event_type, expectedRunId, expectedTeamId, expectedEventName,
          run_id: sess.run_id, team_id: teamId, event_name: sess.event_name },
      });
    }
    const result = timingTransaction(() => {
      let run = getRun(event_type);
      if (run && (run.bound?.event_name !== sess.event_name ||
          (run.bound?.team?.teamId ?? run.bound?.team?.id) !== teamId)) {
        throw Object.assign(new Error("현재 시도의 팀 또는 이벤트 이름이 선택과 다릅니다."), { status: 409 });
      }
      if (!run) {
        if (sess.run_id || sess.saved_record_name != null || sess.saved_record_rowid != null) {
          throw Object.assign(new Error("시도 정보가 일치하지 않습니다. 초기화 후 다시 선택하세요."), { status: 409 });
        }
        const runId = crypto.randomUUID();
        db.prepare(
          "UPDATE wireless_session SET run_id = ?, saved_record_name = NULL, saved_record_rowid = NULL WHERE event_type = ?",
        ).run(runId, event_type);
        resetEngineRun(event_type, { team: sess.team, event_name: sess.event_name }, runId);
        run = getRun(event_type);
      }
      const before = getBoundRecord(event_type, run);
      let saved;
      if (before) {
        const { recordName: name, recordRowid: rowid } = run;
        db.prepare("UPDATE record SET status = ? WHERE id = ?").run(status, run.recordId);
        saved = { name, record: getRecordRow(name, rowid) };
        broadcastEvent("records", {
          type: "update",
          name,
          field: "status",
          recordFiles: getRecordFiles(),
          record: saved.record,
          event_type,
          run_id: run.runId,
        });
      } else {
        saved = engineSaveRecord(event_type, run.bound, null, null, { req }, status);
        if (!saved) throw new Error("판정 저장에 필요한 선택 정보가 없습니다.");
      }
      run.closed = true;
      logger.log(
        req,
        "wireless.status",
        { event_type, status, run_id: run.runId, before, after: saved.record },
        saved.name,
      );
      return { ...saved, session: getSession(event_type) };
    });
    if (!result.success) {
      logger.warn(
        req,
        "wireless.status",
        { error: result.internalError || result.error, event_type, status, run_id: sess.run_id, team: sess.team },
        event_type,
      );
      return res.status(result.status).send(result.error);
    }
    broadcastEvent("wireless:session", result.result.session);
    res.json(result.result);
  });

  // GET /api/wireless/state - 신선 로드용 종합 스냅샷.
  app.get("/api/wireless/state", (req, res) => {
    const result = dbRun(() => ({
      light: getLightState(),
      mapping: getMapping(),
      telemetry: getLiveTelemetry(),
      bridge: getBridgeState(),
      sessions: getSessions(),
      qualityFaults: getLiveQualityFaults(),
      lastEventId: getLastEventId(),
    }));
    if (!result.success) return logger.dbFailure(req, res, result, "wireless.state", "state");
    res.json(result.result);
  });

  // GET /api/wireless/events?since=&limit= - 늦게 합류한 클라이언트의 이벤트 백필.
  app.get("/api/wireless/events", (req, res) => {
    const since = Number.parseInt(req.query.since, 10);
    const sinceId = Number.isFinite(since) ? since : 0;
    let limit = Number.parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit)) limit = 200;
    limit = Math.max(1, Math.min(limit, 1000));
    const result = dbRun(() => ({
      rows: db.prepare("SELECT * FROM wireless_event WHERE id > ? ORDER BY id ASC LIMIT ?")
        .all(sinceId, limit),
      floor: Math.max(0, getLastEventId() - RETAIN_EVENTS),
    }));
    if (!result.success) return logger.dbFailure(req, res, result, "wireless.events", "events", { since: sinceId, limit });
    res.set("X-Wireless-Retention-Floor", String(result.result.floor)).json(result.result.rows);
  });
}
