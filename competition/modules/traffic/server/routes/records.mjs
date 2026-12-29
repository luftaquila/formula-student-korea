import { competitionYearOrNull, currentCompetitionYear } from "../../../../../shared/common/competition-year.mjs";
import { recordChange } from "../services/record-changes.mjs";
import { isTeamActive } from "../../../../lib/team-status.mjs";

export function registerRecordsRoutes({
  app,
  write,
  dbRun,
  getRecordFiles,
  getRecordVisibility,
  getYearRecordGroups,
  validateRecordName,
  logger,
  runRecordPreflight,
  tableExists,
  db,
  broadcastEvent,
  getRecordRows,
  rejectMutation,
  validateRecordData,
  insertRecordRow,
  recordYearFromName,
  currentRecordYear,
  isRecordBoundToActiveTeam,
  timingTransaction,
  getRun,
  getRecordRow,
  recordTarget,
  detachRecordSessions,
  recordFileExists,
  getSession,
  reservedSql,
}) {
  /* ============================================
   API 라우트: /api/records
   ============================================ */

  // GET /api/records - 모든 기록 테이블 목록 조회
  app.get("/api/records", (req, res) => {
    const result = dbRun(() => {
      return getRecordFiles();
    });

    if (!result.success) return logger.dbFailure(req, res, result, "record.list", "records");

    res.json(result.result);
  });

  // GET /api/records/visibility - 기록 파일별 성적 반영 상태 조회
  app.get("/api/records/visibility", (req, res) => {
    res.json(getRecordVisibility());
  });

  // GET /api/records/year/:year - score 집계용 연도별 기록 일괄 조회
  app.get("/api/records/year/:year", (req, res) => {
    const year = competitionYearOrNull(req.params.year);
    if (year == null)
      return res.status(400).send("올바르지 않은 연도입니다.");

    const result = dbRun(() => getYearRecordGroups(year));

    if (!result.success) return logger.dbFailure(req, res, result, "record.year", String(year), { year });
    res.json(result.result);
  });

  // PUT /api/records/:name/visibility - 기록 파일 성적 반영 토글
  app.put("/api/records/:name/visibility", write.record, (req, res) => {
    const validation = validateRecordName(req.params.name);
    if (!validation.valid) {
      logger.warn(req, "record.visibility", { error: validation.error }, req.params.name);
      return res.status(400).send(validation.error);
    }

    const name = validation.value;
    const preflight = runRecordPreflight(req, res, {
      action: "record.visibility",
      operation: "visibility_toggle",
      target: name,
      lookup: () =>
        tableExists(name)
          ? { value: true }
          : {
              rejection: {
                status: 404,
                message: "기록을 찾을 수 없습니다.",
                context: { reason_code: "record_not_found", record_name: name },
              },
            },
    });
    if (!preflight.ok) return;

    const result = dbRun(() => {
      const row = db.prepare("SELECT visible FROM record_visibility WHERE name = ?").get(name);
      const newVisible = row ? (row.visible ? 0 : 1) : 0;
      db.prepare(
        "INSERT INTO record_visibility (name, visible) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET visible = excluded.visible",
      ).run(name, newVisible);
      return { name, visible: newVisible };
    });

    if (!result.success) {
      logger.warn(req, "record.visibility", { error: result.internalError || result.error }, name);
      return res.status(result.status).send(result.error);
    }

    logger.log(req, "record.visibility", { visible: !!result.result.visible }, name);

    broadcastEvent("record-visibility", result.result);

    res.json(result.result);
  });

  // GET /api/records/:name - 특정 기록 조회
  app.get("/api/records/:name", (req, res) => {
    const validation = validateRecordName(req.params.name);
    if (!validation.valid) {
      return res.status(400).send(validation.error);
    }

    const name = validation.value;

    if (!tableExists(name)) {
      return res.status(404).send("기록을 찾을 수 없습니다.");
    }

    const result = dbRun(() => getRecordRows(name));

    if (!result.success) return logger.dbFailure(req, res, result, "record.get", name);

    res.json(result.result);
  });

  // POST /api/records - 새 기록 추가
  app.post("/api/records", write.current, (req, res) => {
    const nameValidation = validateRecordName(req.body.name);
    if (!nameValidation.valid) {
      return rejectMutation(req, res, {
        action: "record.create",
        status: 400,
        message: nameValidation.error,
        target: "record",
        operation: "create",
        context: { requested_name: req.body?.name ?? null },
      });
    }

    const dataValidation = validateRecordData(req.body.data);
    if (!dataValidation.valid) {
      return rejectMutation(req, res, {
        action: "record.create",
        status: 400,
        message: dataValidation.error,
        target: nameValidation.value,
        operation: "create",
        context: {
          entry_num: req.body?.data?.entry?.num ?? null,
          result: req.body?.data?.result ?? null,
          status: req.body?.data?.status ?? null,
        },
      });
    }

    const name = `FSK ${currentCompetitionYear()} ${nameValidation.value}`;
    const data = req.body.data;

    const result = dbRun(() => {
      return db.transaction(() => {
        if (Object.hasOwn(req.body, "expectedName") &&
            (req.body.expectedName !== name || !recordFileExists(name))) {
          throw Object.assign(new Error("선택한 기록 파일이 변경되었습니다. 다시 선택하세요."), { status: 409 });
        }
        return insertRecordRow(name, data);
      })();
    });

    if (!result.success) {
      logger.warn(
        req,
        "record.create",
        { error: result.internalError || result.error, entry_num: data.entry.num, expected_name: req.body.expectedName },
        name,
      );
      return res.status(result.status).send(result.error);
    }

    logger.log(
      req,
      "record.create",
      {
        entry_num: result.result.num,
        team_id: data.entry.teamId ?? data.entry.id ?? null,
        record_id: result.result.recordId,
        rowid: result.result.rowid,
        type: data.type,
        result: data.result ?? null,
        status: data.status ?? null,
      },
      name,
    );

    // SSE 브로드캐스트
    broadcastEvent("records", {
      type: "add",
      name,
      recordFiles: getRecordFiles(),
      record: result.result,
    });

    // 생성된 테이블명 + 행(rowid 포함) 반환 — 내구처럼 같은 기록에 이어붙이는 클라가 PATCH에 쓸
    // 테이블명/rowid를 받는다. 기존 호출부는 본문을 무시하므로 하위호환.
    res.status(201).json({ name, record: result.result });
  });

  function editableRecord(req, res, deleting) {
    const action = deleting ? "record.row_delete" : "record.update";
    const operation = deleting ? "delete_status_only_row" : "update";
    const validation = validateRecordName(req.params.name);
    const name = validation.value;
    const year = recordYearFromName(name);
    const rowid = Number(req.params.rowid);
    const { field, value, expectedRecordId } = req.body ?? {};
    const reject = (status, message) => {
      rejectMutation(req, res, {
        action, operation, status, message, target: name || "record",
        context: { requested_name: req.params.name, rowid: req.params.rowid, record_year: year },
      });
      return null;
    };
    if (!validation.valid) return reject(400, validation.error);
    if (year == null) return reject(400, "기록 이름에서 대회 연도를 확인할 수 없습니다.");
    if (year !== currentRecordYear()) return reject(409, "현재 연도의 기록만 수정할 수 있습니다.");
    if (!/^[0-9]+$/.test(req.params.rowid) || !Number.isSafeInteger(rowid) || rowid < 1) {
      return reject(400, "올바르지 않은 rowid입니다.");
    }
    const preflight = runRecordPreflight(req, res, {
      action, operation, target: name,
      lookup() {
        const context = { record_name: name, rowid, field, year };
        const failure = (status, message, reason_code) => ({
          rejection: { status, message, context: { ...context, reason_code } },
        });
        if (!recordFileExists(name)) return failure(404, "기록을 찾을 수 없습니다.", "record_not_found");
        const row = recordTarget(name, rowid);
        if (!row) return failure(404, "기록을 찾을 수 없습니다.", "record_row_not_found");
        Object.assign(context, { record_id: row.id, team_id: row.team_id ?? null, team_num: row.num });
        if (expectedRecordId !== undefined && expectedRecordId !== row.id) {
          context.expected_record_id = expectedRecordId;
          return failure(409, "기록이 교체되었습니다. 다시 선택하세요.", "record_replaced");
        }
        if (!isTeamActive(db, year, row.num)) {
          return failure(409, "비활성화된 엔트리의 기록은 수정할 수 없습니다.", "inactive_or_missing_team");
        }
        if (deleting) {
          if (row.result != null) {
            Object.assign(context, { result: row.result, status: row.status });
            return failure(409, "측정시간이 있는 기록은 삭제할 수 없습니다. 판정을 변경하세요.", "timed_record");
          }
          return { value: row };
        }
        const change = recordChange(field, value, row);
        if (change.error) {
          if (field === "status") context.requested_status = value ?? null;
          if (field === "result") context.requested_result = value ?? null;
          return failure(400, change.error, "invalid_record_change");
        }
        if (field === "status" && row.status === "DSQ" && value !== "DSQ" &&
            !isRecordBoundToActiveTeam(year, row)) {
          return failure(409, "팀 연결이 없는 레거시 DSQ 기록은 판정을 변경할 수 없습니다.",
            "missing_active_canonical_team_binding");
        }
        return { value: { ...row, change } };
      },
    });
    return preflight.ok ? preflight.value : null;
  }

  app.patch("/api/records/:name/:rowid", write.record, (req, res) => {
    const row = editableRecord(req, res, false);
    if (!row) return;
    const { name, legacy_rowid: rowid, change: { field, value } } = row;
    const execute = field === "status" ? timingTransaction : dbRun;
    const result = execute(() => {
      const updated = db.prepare(`
        UPDATE record SET ${field} = ? WHERE id = ? AND name = ? AND legacy_rowid = ?
        RETURNING num, result, status, scoreboard, detail, cones, oc
      `).get(value, row.id, name, rowid);
      if (!updated) throw Object.assign(new Error("기록이 변경되었습니다."), { status: 409 });
      if (field === "status") {
        const sessions = db.prepare(`
          SELECT event_type, run_id FROM wireless_session
          WHERE saved_record_name = ? AND saved_record_rowid = ?
        `).all(name, rowid);
        for (const session of sessions) {
          const run = getRun(session.event_type);
          if (!run || run.runId !== session.run_id || run.recordId !== row.id || run.closed) continue;
          run.closed = true;
          broadcastEvent("wireless:session", getSession(session.event_type));
        }
      }
      if (field === "cones" || field === "oc") return { num: updated.num, [field]: updated[field] };
      const { num, result, status, scoreboard } = updated;
      return field === "detail"
        ? { num, result, status, scoreboard, detail: updated.detail }
        : { num, result, status, scoreboard };
    });

    if (!result.success) {
      logger.warn(
        req,
        "record.update",
        {
          error: result.internalError || result.error,
          rowid,
          field,
          requested_value: value ?? null,
        },
        name,
      );
      return res.status(result.status).send(result.error);
    }

    const updateAudit = { entry_num: row.num, record_id: row.id, rowid, field, ...result.result };
    if (field === "status") {
      updateAudit.before = { result: row.result, status: row.status };
      updateAudit.after = { result: result.result.result, status: result.result.status };
    }
    logger.log(req, "record.update", updateAudit, name);

    // SSE 브로드캐스트 (업데이트된 전체 행 포함)
    try {
      const updatedRow = getRecordRow(name, rowid);
      broadcastEvent("records", {
        type: "update",
        name,
        field,
        recordFiles: getRecordFiles(),
        record: updatedRow,
      });
    } catch (e) {
      logger.warn(req, "record.update", { error: e.message, phase: "sse_broadcast" }, name);
    }

    res.json(result.result);
  });

  // DELETE /api/records/:name/:rowid - 시간 없는 판정 전용 행 취소.
  // 측정 원시값이 있는 행은 상태로 보존해야 하므로 이 경로에서 삭제하지 않는다.
  app.delete("/api/records/:name/:rowid", write.record, (req, res) => {
    const row = editableRecord(req, res, true);
    if (!row) return;
    const { name, legacy_rowid: rowid } = row;
    const result = dbRun(() =>
      db.transaction(() => {
        const before = getRecordRow(name, rowid);
        const affectedSessions = detachRecordSessions(name, rowid);
        const deleted = db.prepare("DELETE FROM record WHERE id = ? AND result IS NULL").run(row.id);
        if (deleted.changes !== 1) throw Object.assign(new Error("기록 삭제 대상이 변경되었습니다."), { status: 409 });
        if (!recordFileExists(name))
          db.prepare("DELETE FROM record_visibility WHERE name = ?").run(name);
        return { before, affectedSessions };
      })(),
    );
    if (!result.success) {
      logger.warn(
        req,
        "record.row_delete",
        { error: result.internalError || result.error, rowid },
        name,
      );
      return res.status(result.status).send(result.error);
    }

    logger.log(req, "record.row_delete", { rowid, ...result.result }, name);
    for (const { event_type: eventType } of result.result.affectedSessions) {
      broadcastEvent("wireless:session", getSession(eventType));
    }
    broadcastEvent("records", {
      type: "remove",
      name,
      rowid,
      recordFiles: getRecordFiles(),
      record: result.result.before,
    });
    res.json({ name, rowid, deleted: true });
  });

  // DELETE /api/records/:name - 기록 테이블 삭제
  app.delete("/api/records/:name", write.record, (req, res) => {
    const validation = validateRecordName(req.params.name);
    if (!validation.valid) {
      return res.status(400).send(validation.error);
    }

    const name = validation.value;
    const preflight = runRecordPreflight(req, res, {
      action: "record.delete",
      operation: "delete",
      target: name,
      lookup: () =>
        tableExists(name)
          ? { value: true }
          : {
              rejection: {
                status: 404,
                message: "기록을 찾을 수 없습니다.",
                context: { reason_code: "record_not_found", record_name: name },
              },
            },
    });
    if (!preflight.ok) return;

    const result = dbRun(() =>
      db.transaction(() => {
        const affectedSessions = detachRecordSessions(name);
        const deleted = db.prepare("DELETE FROM record WHERE name = ?").run(name).changes;
        const legacy = db
          .prepare(
            `SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? AND name NOT IN (${reservedSql})`,
          )
          .get(name);
        if (legacy) db.exec(`DROP TABLE IF EXISTS '${name}'`);
        db.prepare("DELETE FROM record_visibility WHERE name = ?").run(name);
        return { deleted, affectedSessions };
      })(),
    );

    if (!result.success) {
      logger.warn(req, "record.delete", { error: result.internalError || result.error }, name);
      return res.status(result.status).send(result.error);
    }

    logger.log(req, "record.delete", result.result, name);
    for (const { event_type } of result.result.affectedSessions) {
      broadcastEvent("wireless:session", getSession(event_type));
    }

    // SSE 브로드캐스트
    broadcastEvent("records", { type: "delete", name, recordFiles: getRecordFiles() });

    res.status(200).send();
  });
}
