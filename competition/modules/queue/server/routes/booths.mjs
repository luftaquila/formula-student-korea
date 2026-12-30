import { validateEntryNum } from "../../../../../shared/common/validation.mjs";

function boothNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^[0-9]+$/.test(value))) return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function registerBoothsRoutes({
  app, write, validateInspection, dbRun, getBoothsForType, logger, currentYear,
  requestTeamActivity, queueCommands, boothCommands, broadcastChanges, sendSmsNotification,
}) {
  function readBooth(req, res) {
    const type = validateInspection(req.params.type);
    const boothNum = boothNumber(req.params.boothNum);
    if (!type.valid || !boothNum) {
      res.status(400).send(type.error || "올바르지 않은 부스 번호입니다.");
      return null;
    }
    return { type: type.value, boothNum };
  }

  function readOccupiedBooth(req, res) {
    const key = readBooth(req, res);
    if (!key) return null;
    const { occupied_by, entered_at } = req.body ?? {};
    if (!Number.isSafeInteger(occupied_by) || occupied_by < 1 || !Number.isSafeInteger(entered_at) || entered_at < 0) {
      res.status(400).send("입차 정보가 필요합니다. 화면을 새로고침하세요.");
      return null;
    }
    return { ...key, occupied_by, entered_at };
  }

  app.get("/api/admin/booths/:type", (req, res) => {
    const type = validateInspection(req.params.type);
    if (!type.valid) return res.status(400).send(type.error);
    const result = dbRun(() => getBoothsForType(type.value));
    if (!result.success) return logger.dbFailure(req, res, result, "booth.list", type.value);
    res.json(result.result);
  });

  app.patch("/api/admin/booths/:type/config", write.current, (req, res) => {
    const inspection = validateInspection(req.params.type);
    if (!inspection.valid) return res.status(400).send(inspection.error);
    const type = inspection.value;
    const count = boothNumber(req.body?.count);
    if (!count || count > 100) return res.status(400).send("부스 수는 1~100 사이여야 합니다.");

    const result = dbRun(() => boothCommands.configure(type, count));
    if (!result.success) return logger.dbFailure(req, res, result, "booth.count", type, { count });
    logger.log(req, "booth.count", { count }, type);
    broadcastChanges(result.result);
    res.status(200).send();
  });

  app.patch("/api/admin/booths/:type/:boothNum", write.current, (req, res) => {
    const key = readBooth(req, res);
    if (!key) return;
    const active = req.body?.active;
    if (typeof active !== "boolean") return res.status(400).send("부스 활성 상태가 올바르지 않습니다.");
    const detail = { booth: key.boothNum, active };
    const result = dbRun(() => boothCommands.toggle(key, active));
    if (!result.success) return logger.dbFailure(req, res, result, "booth.toggle", key.type, detail);
    logger.log(req, "booth.toggle", detail, key.type);
    broadcastChanges(result.result);
    res.status(200).send();
  });

  app.post("/api/admin/booths/:type/:boothNum/enter", write.current, (req, res) => {
    const key = readBooth(req, res);
    if (!key) return;
    const entry = validateEntryNum(req.body?.num);
    if (!entry.valid) return res.status(400).send(entry.error);
    const num = entry.value;
    const year = currentYear();
    const activity = requestTeamActivity(req, res, { action: "booth.enter", num, year });
    if (!activity.ok) return;
    const detail = { year, team_num: num, inspection: key.type, booth: key.boothNum };
    if (!activity.active) {
      logger.warn(req, "booth.enter", {
        ...detail, error: "inactive_or_missing_team", reason: "inactive_or_missing_team",
      }, `#${num}`);
      return res.status(409).send("비활성화된 엔트리는 부스에 입장시킬 수 없습니다.");
    }
    const teamId = activity.team.id ?? null;
    const result = dbRun(() => queueCommands.enter({ ...key, num, year, teamId }));
    if (!result.success) {
      return logger.dbFailure(req, res, result, "booth.enter", `#${num}`, { ...detail, phase: "mutation_preflight" });
    }
    logger.log(req, "booth.enter", { ...detail, team_id: teamId }, `#${num}`);
    broadcastChanges(result.result);
    res.status(200).send();
    sendSmsNotification(result.result);
  });

  app.patch("/api/admin/booths/:type/:boothNum/timer", write.current, (req, res) => {
    const key = readOccupiedBooth(req, res);
    if (!key) return;
    const paused = req.body?.paused;
    if (typeof paused !== "boolean") return res.status(400).send("타이머 상태가 올바르지 않습니다.");

    const action = paused ? "booth.timer.pause" : "booth.timer.resume";
    const result = boothCommands.setTimer(key, paused);
    const detail = {
      inspection: key.type, booth: key.boothNum, team_id: result.before?.occupied_team_id, before: result.before,
    };
    if (!result.success) return logger.dbFailure(req, res, result, action, key.type, detail);
    const { after } = result.result;
    logger.log(req, action, { ...detail, after }, `#${after.occupied_by}`);
    broadcastChanges(result.result);
    res.json(after);
  });

  app.post("/api/admin/booths/:type/:boothNum/exit", write.current, (req, res) => {
    const key = readOccupiedBooth(req, res);
    if (!key) return;
    const result = boothCommands.exit(key);
    const detail = { inspection: key.type, booth: key.boothNum, before: result.before };
    if (!result.success) {
      return logger.dbFailure(req, res, result, "booth.exit", key.type, { ...detail, current_year: currentYear() });
    }
    const change = result.result;
    logger.log(req, "booth.exit", {
      ...detail,
      team_id: change.teamId,
      team_num: change.num,
      state_year: change.stateYear,
      current_year: change.currentYear,
      normalized_historical_state: change.historical,
      after: change.after,
      open_log: { action: change.logAction, count: 1 },
    }, `#${change.num}`);
    broadcastChanges(change);
    res.status(200).send();
  });
}
