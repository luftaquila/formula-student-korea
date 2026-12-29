import { inspectionLastCallSms } from "../../../../../shared/common/sms-template.mjs";

export function registerQueueRoutes({
  app,
  write,
  site,
  readInspectionTeam,
  currentYear,
  dbRun,
  getQueueRankRow,
  logger,
  smsClient,
  inspections,
  kioskRegisterRateLimit,
  validatePhone,
  requestTeamActivity,
  queueCommands,
  broadcastChanges,
  sendSmsNotification,
}) {
  // POST /api/admin/inspection/:type/:num/last-call - 대기 팀에 즉시 입차 문자 발송
  app.post("/api/admin/inspection/:type/:num/last-call", write.current, async (req, res) => {
    const team = readInspectionTeam(req, res, req.params.num);
    if (!team) return;
    const { type, num } = team;
    const year = currentYear();
    const lookup = dbRun(() => getQueueRankRow(type, num, year));
    if (!lookup.success) {
      logger.warn(
        req,
        "queue.last_call",
        {
          error: lookup.internalError || lookup.error,
          phase: "queue_lookup",
          year,
          team_num: num,
          inspection: type,
        },
        `#${num}`,
      );
      return res.status(lookup.status).send(lookup.error);
    }
    if (!lookup.result) {
      logger.warn(
        req,
        "queue.last_call",
        {
          error: "queue_entry_not_found",
          year,
          team_num: num,
          inspection: type,
        },
        `#${num}`,
      );
      return res.status(404).send("대기 중인 엔트리가 아닙니다.");
    }
    if (!smsClient.isAvailable()) {
      logger.warn(
        req,
        "queue.last_call",
        {
          error: "sms_configuration_unavailable",
          year,
          team_num: num,
          inspection: type,
        },
        `#${num}`,
      );
      return res.status(503).send("SMS 설정을 사용할 수 없습니다.");
    }

    try {
      const { response, status } = await smsClient.send(
        lookup.result.phone,
        inspectionLastCallSms({ shortName: site.shortName, year, num, inspection: inspections[type] }),
      );
      logger.log(
        req,
        "queue.last_call",
        {
          year,
          inspection: type,
          status,
          response,
        },
        `#${num}`,
      );
      return res.status(200).send();
    } catch (error) {
      logger.warn(
        req,
        "queue.last_call",
        {
          error: error?.response || error?.message || String(error),
          code: error?.code,
          status: error?.status,
          year,
          team_num: num,
          inspection: type,
        },
        `#${num}`,
      );
      return res.status(502).send("문자 발송에 실패했습니다.");
    }
  });

  /* ============================================
   API 라우트: Admin - 대기열 등록/삭제
   ============================================ */

  // POST /api/admin/register/:type - 대기열에 엔트리 등록
  app.post("/api/admin/register/:type", write.current, kioskRegisterRateLimit, (req, res) => {
    const team = readInspectionTeam(req, res, req.body?.num);
    if (!team) return;
    const { type, num } = team;
    const phoneValidation = validatePhone(req.body.phone);
    if (!phoneValidation.valid) {
      return res.status(400).send(phoneValidation.error);
    }

    const phone = phoneValidation.value;
    const year = currentYear();

    const activity = requestTeamActivity(req, res, { action: "queue.register", num, year });
    if (!activity.ok) return;
    if (!activity.active) {
      logger.warn(req, "queue.register", { error: "존재하지 않는 엔트리", num }, "#" + num);
      return res.status(400).send("존재하지 않는 엔트리 번호입니다.");
    }

    const result = dbRun(() => queueCommands.register({ type, num, phone, year, kiosk: req.user?.kind === "device" }));
    if (!result.success) {
      const detail = result.code === "cancel_penalty" ? { reason: result.code } : {};
      return logger.dbFailure(req, res, result, "queue.register", `#${num}`, detail);
    }

    logger.log(req, "queue.register", { inspection: type, phone }, `#${num}`);
    broadcastChanges(result.result);
    res.status(201).send();
  });

  // POST /api/admin/cancel/:type - 대기열에서 엔트리 취소 (페널티 적용)
  app.post("/api/admin/cancel/:type", write.current, (req, res) => {
    const team = readInspectionTeam(req, res, req.body?.num);
    if (!team) return;
    const { type, num } = team;
    const year = currentYear();

    const result = dbRun(() => queueCommands.cancel({ type, num, year }));
    if (!result.success) {
      return logger.dbFailure(req, res, result, "queue.cancel", `#${num}`, {
        phase: "mutation_preflight", year, team_num: num, inspection: type,
      });
    }

    logger.log(
      req,
      "queue.cancel",
      result.result.appliedPenalty
        ? {
            inspection: type,
            penalty_minutes: result.result.appliedPenalty.minutes,
            penalty_until: result.result.appliedPenalty.until,
          }
        : { inspection: type, penalty: false },
      `#${num}`,
    );

    broadcastChanges(result.result);
    res.status(200).send();
    sendSmsNotification(result.result);
  });
}
