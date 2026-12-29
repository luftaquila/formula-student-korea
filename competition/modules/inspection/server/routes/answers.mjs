import { isCompetitionPreparationYear } from "../../../../../shared/common/competition-year.mjs";
import { ANSWER, MEMO, createAnswerWriter } from "../services/answer-writes.mjs";
import { parseCalculationConfig } from "../../lib/calculations.mjs";

export function registerAnswersRoutes({
  app,
  write,
  teamPreflight,
  mutationTemplatePreflight,
  dbRun,
  db,
  addInspectorForItemEdit,
  logger,
  broadcastEvent,
  saveCategoryResult,
}) {
  const save = createAnswerWriter({ db, addInspectorForItemEdit });

  function target(req, res, action) {
    const { year, team_num, item_id } = req.body;
    let message;
    if (!year || team_num == null || !item_id) message = "필수 필드가 누락되었습니다.";
    else if (![year, team_num, item_id].every(Number.isInteger)) message = "필수 필드가 올바르지 않습니다.";
    else if (team_num < 1) message = "올바르지 않은 팀 번호입니다.";
    if (message) {
      res.status(400).send(message);
      return null;
    }
    if (!teamPreflight(req, res, { action, year, teamNum: team_num })) return null;
    if (!isCompetitionPreparationYear(year)) {
      res.status(409).send("현재 또는 다음 연도 데이터만 수정할 수 있습니다.");
      return null;
    }
    return mutationTemplatePreflight(req, res, { action, id: item_id, year });
  }

  function writeField(req, res, spec, item, value) {
    const { year, team_num, item_id, mutation_id } = req.body;
    const { event, field } = spec;
    const action = `${event}.update`;
    const expected = Object.hasOwn(req.body, spec.expected) ? req.body[spec.expected] : undefined;
    const updatedBy = req.user?.realname?.trim() || "";
    const result = dbRun(() => save(spec, { year, teamNum: team_num, itemId: item_id, value, expected, updatedBy }));
    if (!result.success) return logger.dbFailure(req, res, result, action, `#${team_num}`, { year, item_id });

    const { conflict, changed, current, inspector } = result.result;
    if (conflict) {
      const code = "INSPECTION_STALE_WRITE";
      logger.warn(req, `${event}.stale_write`, {
        code, year, item_id, [spec.expected]: expected, requested: value, current,
      }, `#${team_num}`);
      return res.status(409).json({
        code, message: "다른 사용자가 먼저 수정했습니다. 새로고침 후 다시 작성하세요.", current,
      });
    }

    const response = { ...current, mutation_id: typeof mutation_id === "string" ? mutation_id : undefined };
    if (changed) {
      logger.log(req, action, {
        year, item_id, item_name: item.name, [field]: value, updated_by: updatedBy,
        inspector_added: inspector.changed, inspectors: inspector.inspectors,
      }, `#${team_num}`);
      broadcastEvent(event, { year, team_num, item_id, ...response });
      if (inspector.changed) {
        broadcastEvent("inspector", { year, team_num, category_id: inspector.categoryId, inspectors: inspector.inspectors });
      }
    }
    res.json(response);
  }

  app.put("/api/sheet/answer", write.body, (req, res) => {
    const item = target(req, res, "answer.update");
    if (!item) return;
    const value = req.body.value ?? "";
    if (
      item.answer_type === "passfail" &&
      !["", "PASS", "FAIL", "N/A"].includes(value)
    ) {
      return res.status(400).send("PASS, FAIL 또는 N/A만 입력할 수 있습니다.");
    }
    if (
      item.answer_type === "counter" &&
      value !== "" &&
      !/^(0|[1-9]\d*)$/.test(String(value))
    ) {
      return res.status(400).send("증감 숫자는 0 이상의 정수만 입력할 수 있습니다.");
    }
    if (item.answer_type === "stopwatch") {
      return res.status(400).send("스톱워치 항목은 응답을 저장하지 않습니다.");
    }
    if (parseCalculationConfig(item.calculation)?.mode === "computed") {
      return res.status(400).send("자동 계산 문항에는 값을 직접 저장할 수 없습니다.");
    }
    writeField(req, res, ANSWER, item, value);
  });

  app.put("/api/sheet/memo", write.body, (req, res) => {
    const item = target(req, res, "memo.update");
    if (!item) return;
    writeField(req, res, MEMO, item, req.body.memo ?? "");
  });

  // PUT /api/sheet/category-result - 카테고리 결과 upsert
  app.put("/api/sheet/category-result", write.body, (req, res) => {
    const { year, team_num, category_id, result: catResult } = req.body;
    if (!year || team_num == null || !category_id)
      return res.status(400).send("필수 필드가 누락되었습니다.");
    if (!Number.isInteger(year) || !Number.isInteger(team_num) || !Number.isInteger(category_id)) {
      return res.status(400).send("필수 필드가 올바르지 않습니다.");
    }
    if (team_num < 1) return res.status(400).send("올바르지 않은 팀 번호입니다.");
    if (!teamPreflight(req, res, { action: "category_result.update", year, teamNum: team_num }))
      return;
    if (
      catResult !== undefined &&
      catResult !== null &&
      catResult !== "" &&
      !["PASS", "FAIL"].includes(catResult)
    ) {
      return res.status(400).send("결과는 PASS, FAIL 또는 비움이어야 합니다.");
    }
    if (!isCompetitionPreparationYear(year))
      return res.status(409).send("현재 또는 다음 연도 데이터만 수정할 수 있습니다.");
    const templateCat = mutationTemplatePreflight(req, res, {
      action: "category_result.update",
      id: category_id,
      year,
      level: "category",
    });
    if (!templateCat) return;

    const r = dbRun(() => saveCategoryResult(req.body));
    if (!r.success) {
      logger.warn(
        req,
        "category_result.update",
        { error: r.internalError || r.error, year, category_id },
        `#${team_num}`,
      );
      return res.status(r.status).send(r.error);
    }

    if (r.result.incomplete) {
      logger.warn(req, "category_result.update", {
        error: "category_incomplete", reason: "category_pass_requires_complete_responses",
        year, category_id, completed: r.result.completed, total: r.result.total, requested_result: catResult,
      }, `#${team_num}`);
      return res.status(409).send("모든 문항을 입력한 뒤 PASS할 수 있습니다.");
    }
    if (r.result.conflict) {
      logger.warn(req, "category_result.update", {
        error: "stale_category", year, category_id, requested_result: catResult,
      }, `#${team_num}`);
      return res.status(409).send("검차 응답 또는 판정을 다시 확인하세요. 변경 내용이 보이지 않으면 새로고침하세요.");
    }

    logger.log(
      req,
      "category_result.update",
      { year, category_id, category_name: templateCat.name, result: catResult },
      `#${team_num}`,
    );
    broadcastEvent("category-result", { year, team_num, category_id, result: catResult ?? "" });

    res.status(200).send();
  });
}
