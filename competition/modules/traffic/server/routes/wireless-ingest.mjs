import { prepareBatch, storeEvidence } from "../services/ingest.mjs";
import { nodeId } from "../../lib/wireless-protocol.mjs";

export function registerWirelessIngestRoutes({
  app,
  write,
  rejectMutation,
  timingTransaction,
  stageBridgeSeen,
  db,
  liveTelemetry,
  readTimingContext,
  broadcastEvent,
  enforceArmedWirelessQuality,
  processIngestedEvidence,
  logger,
  readLastBridgeSeenIso,
}) {
  app.post("/api/wireless/ingest", write.current, (req, res) => {
    const body = req.body || {};
    const events = Array.isArray(body.events) ? body.events : [];
    const telemetry = Array.isArray(body.telemetry) ? body.telemetry : [];
    if (events.length > 200 || telemetry.length > 200) {
      return rejectMutation(req, res, {
        action: "wireless.ingest",
        status: 400,
        message: "ingest 배치가 너무 큽니다.",
        target: "bridge",
        operation: "ingest",
        context: { counts: { events: events.length, telemetry: telemetry.length }, limit: 200 },
      });
    }

    const { captures, staged, updates, security, rejected, reasons } =
      prepareBatch(events, telemetry, liveTelemetry);
    const result = timingTransaction(() => {
      const bridge = stageBridgeSeen();
      const evidence = storeEvidence(db, captures);
      const context = readTimingContext();
      context.bridge = bridge;
      context.telemetry = staged;
      if (updates.length) broadcastEvent("wireless:telemetry", { telemetry: updates });
      enforceArmedWirelessQuality(req);
      processIngestedEvidence(evidence.inserted, staged.get("0")?.master_boot_id);
      return { bridge, ...evidence };
    });

    if (!result.success) {
      const error = result.internalError || result.error;
      logger.warn(
        req,
        "wireless.ingest",
        {
          error,
          reason: error,
          operation: "ingest",
          phase: "database_mutation",
          requested_bridge_online: true,
          counts: { events: events.length, telemetry: telemetry.length },
        },
        "bridge",
      );
      return res.status(result.status).send(result.error);
    }

    const transitioned = result.result.bridge.transitioned;
    if (transitioned) {
      logger.log(
        req,
        "wireless.bridge",
        { online: true, last_seen: readLastBridgeSeenIso() },
        "bridge",
      );
    }
    // 부분 거부는 데이터 손실 가능성이라 반드시 로깅(어떤 사유로 몇 건이 버려졌는지).
    if (rejected > 0) {
      logger.warn(req, "wireless.ingest", {
        rejected,
        reasons,
        counts: { events: events.length, telemetry: telemetry.length },
      });
    }
    const insertedIds = result.result.inserted.map((event) => Number(event.id));
    logger.log(
      req,
      "wireless.ingest",
      {
        counts: {
          events: events.length,
          telemetry: telemetry.length,
          stored: insertedIds.length,
          deduped: result.result.deduped,
          rejected,
        },
        event_id_range:
          insertedIds.length > 0
            ? { first: Math.min(...insertedIds), last: Math.max(...insertedIds) }
            : null,
        source_nodes: [
          ...new Set([...events, ...telemetry].map((item) => nodeId(item?.node_id) ?? "invalid")),
        ].sort(),
      },
      "bridge",
    );
    // 보안 관측: 인증거부(위조/키불일치/replay 등) 증가 또는 미프로비저닝을 /api/logs로 가시화.
    // node 0 = 마스터의 AEAD 검증 실패(귀속 불가), node 1..6 = 그 센서의 인증후 거부.
    for (const s of security) {
      logger.warn(
        req,
        "wireless.security",
        s.unprovisioned
          ? { node: s.node, unprovisioned: true }
          : { node: s.node, sec_drop: s.sec_drop, delta: s.delta },
        `node ${s.node}`,
      );
    }
    res.json({
      stored: result.result.stored,
      deduped: result.result.deduped,
      rejected,
      acknowledged: result.result.acknowledged,
    });
  });
}
