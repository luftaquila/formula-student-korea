import { serializeCalculationConfig } from "../../lib/calculations.mjs";
import { importedReference } from "../services/rule-plan.mjs";
import { RuleCatalogError } from "../../lib/rule-refs.mjs";
import { normalizeExcludedTypes, TEMPLATE_ANSWER_TYPES } from "../services/templates.mjs";
import { copyTemplateRows, importTemplateRows, insertTemplateRows, newTemplateRow } from "../services/template-rows.mjs";
import { competitionYearOrNull, isCompetitionPreparationYear } from "../../../../../shared/common/competition-year.mjs";

export function registerTemplatesRoutes({
  app,
  write,
  dbRun,
  getTemplateTree,
  logger,
  db,
  validateStoredCalculationGraph,
  templateNodePreflight,
  normalizeStoredCounterAnswer,
  rulesCatalog,
  catalogRelease,
  ruleCatalogFailure,
  invalidRuleRefs,
}) {
  // GET /api/sheet/template - 연도별 템플릿 트리 반환
  app.get("/api/sheet/template", (req, res) => {
    const year = competitionYearOrNull(req.query.year);
    if (!year) return res.status(400).send("연도를 지정해야 합니다.");

    const result = dbRun(() => getTemplateTree(year, req));

    if (!result.success) {
      logger.warn(
        req,
        "template.read",
        { error: result.internalError || result.error, year },
        String(year),
      );
      return res.status(result.status).send(result.error);
    }
    res.json(result.result);
  });

  // POST /api/sheet/template - 노드 생성
  app.post("/api/sheet/template", write.body, (req, res) => {
    const { year, level, name } = req.body;
    if (!year || !level || !name) return res.status(400).send("필수 필드가 누락되었습니다.");
    let row;
    try {
      row = newTemplateRow(req.body);
    } catch (error) {
      logger.warn(req, "template.create", { error: error.message, year, level }, String(name));
      return res.status(400).send(error.message);
    }
    const result = dbRun(() => db.transaction(() =>
      insertTemplateRows(db, year, [row], validateStoredCalculationGraph),
    )());
    if (!result.success) return logger.dbFailure(req, res, result, "template.create", name, { year, level });
    logger.log(req, "template.create", { year, level }, name);
    res.json({ id: result.result, field_key: row.field_key });
  });

  // PUT /api/sheet/template/:id - 노드 수정
  app.put("/api/sheet/template/:id", write.template, (req, res) => {
    const id = Number(req.params.id);
    // 수정 가능 필드는 아래 구조 분해로 고정된다 — body의 다른 키는 도달 불가
    const {
      name,
      sort_order,
      answer_type,
      remarks,
      unit,
      pdf_include,
      excluded_types,
      calculation,
    } = req.body;
    if (answer_type && !TEMPLATE_ANSWER_TYPES.includes(answer_type))
      return res.status(400).send("올바르지 않은 answer_type 값입니다.");

    const fields = [];
    const params = [];
    if (name !== undefined) {
      fields.push("name = ?");
      params.push(name);
    }
    if (sort_order !== undefined) {
      fields.push("sort_order = ?");
      params.push(sort_order);
    }
    if (answer_type !== undefined) {
      fields.push("answer_type = ?");
      params.push(answer_type || null);
    }
    if (remarks !== undefined) {
      fields.push("remarks = ?");
      params.push(remarks);
    }
    if (unit !== undefined) {
      fields.push("unit = ?");
      params.push(unit);
    }
    if (pdf_include !== undefined) {
      fields.push("pdf_include = ?");
      params.push(pdf_include ? 1 : 0);
    }
    if (excluded_types !== undefined) {
      const excluded = normalizeExcludedTypes(excluded_types);
      if (excluded === null) return res.status(400).send("올바르지 않은 excluded_types 값입니다.");
      fields.push("excluded_types = ?");
      params.push(excluded);
    }
    if (calculation !== undefined) {
      let storedCalculation;
      try {
        storedCalculation = serializeCalculationConfig(calculation);
      } catch (e) {
        return res.status(400).send(e.message);
      }
      fields.push("calculation = ?");
      params.push(storedCalculation);
    }

    if (!fields.length) return res.status(400).send("수정할 필드가 없습니다.");

    const node = templateNodePreflight(req, res, {
      action: "template.update",
      id,
      columns: "name, level, year, answer_type, calculation",
    });
    if (!node) return;
    const resultingAnswerType = answer_type === undefined ? node.answer_type : answer_type || null;
    if (calculation && (node.level !== "item" || resultingAnswerType !== "number")) {
      return res.status(400).send("숫자 문항에만 계산을 설정할 수 있습니다.");
    }
    if (
      answer_type !== undefined &&
      resultingAnswerType !== "number" &&
      calculation === undefined &&
      node.calculation
    ) {
      fields.push("calculation = ?");
      params.push("");
    }
    params.push(id);

    const result = dbRun(() =>
      db.transaction(() => {
        const update = db
          .prepare(`UPDATE sheet_template SET ${fields.join(", ")} WHERE id = ?`)
          .run(...params);
        validateStoredCalculationGraph(node.year);
        let normalizedAnswers = 0;
        const nextAnswerType = answer_type || null;

        if (
          answer_type !== undefined &&
          node.level === "item" &&
          ["counter", "stopwatch"].includes(nextAnswerType)
        ) {
          const rows = db
            .prepare("SELECT year, team_num, value FROM sheet_answer WHERE item_id = ?")
            .all(id);
          const normalizeAnswer = db.prepare(`
        UPDATE sheet_answer
        SET value = ?,
            answer_updated_at = ?,
            answer_updated_by = ?
        WHERE year = ? AND team_num = ? AND item_id = ?
      `);
          const updatedAt = new Date().toISOString();
          const updatedBy = req.user?.realname?.trim() || "";

          for (const row of rows) {
            const normalized =
              nextAnswerType === "stopwatch" ? "" : normalizeStoredCounterAnswer(row.value);
            if (row.value === normalized) continue;
            if (!updatedBy) {
              throw {
                status: 409,
                message: "계정 실명을 확인할 수 없어 저장할 수 없습니다. 다시 로그인하세요.",
              };
            }
            normalizedAnswers += normalizeAnswer.run(
              normalized,
              updatedAt,
              updatedBy,
              row.year,
              row.team_num,
              id,
            ).changes;
          }
        }

        return { changes: update.changes, normalizedAnswers };
      })(),
    );

    if (!result.success) {
      logger.warn(
        req,
        "template.update",
        { error: result.internalError || result.error },
        node.name,
      );
      return res.status(result.status).send(result.error);
    }
    if (!result.result.changes) {
      logger.warn(
        req,
        "template.update",
        { error: "항목을 찾을 수 없습니다 (동시 삭제 추정)", id, year: node.year },
        node.name,
      );
      return res.status(404).send("항목을 찾을 수 없습니다.");
    }
    logger.log(
      req,
      "template.update",
      {
        fields: Object.fromEntries(fields.map((f, i) => [f.split(" = ")[0], params[i]])),
        normalized_answers: result.result.normalizedAnswers,
      },
      node.name,
    );
    res.status(200).send();
  });

  // DELETE /api/sheet/template/:id - 노드 삭제 (CASCADE)
  app.delete("/api/sheet/template/:id", write.template, (req, res) => {
    const id = Number(req.params.id);
    const node = templateNodePreflight(req, res, {
      action: "template.delete",
      id,
      columns: "year, level, name",
    });
    if (!node) return;
    if (!isCompetitionPreparationYear(node.year)) {
      logger.warn(
        req,
        "template.delete",
        { error: "쓰기 허용 범위 밖 템플릿 삭제 거부", year: node.year },
        node.name,
      );
      return res.status(409).send("현재 또는 다음 연도 템플릿만 수정할 수 있습니다.");
    }

    const result = dbRun(() =>
      db.transaction(() => {
        const info = db.prepare("DELETE FROM sheet_template WHERE id = ?").run(id);
        validateStoredCalculationGraph(node.year);
        return info;
      })(),
    );

    if (!result.success) {
      logger.warn(
        req,
        "template.delete",
        { error: result.internalError || result.error },
        node.name,
      );
      return res.status(result.status).send(result.error);
    }
    logger.log(req, "template.delete", { year: node.year, level: node.level, id }, node.name);
    res.status(200).send();
  });

  // POST /api/sheet/template/reorder - 형제 노드 순서 변경
  app.post("/api/sheet/template/reorder", write.reorder, (req, res) => {
    const { items } = req.body;
    const rejectReorder = (status, message, context = {}) => {
      logger.warn(
        req,
        "template.reorder",
        {
          error: message,
          phase: "batch_preflight",
          ...context,
        },
        "batch",
      );
      return res.status(status).send(message);
    };
    if (!Array.isArray(items)) return rejectReorder(400, "items 배열이 필요합니다.");
    if (items.length === 0)
      return rejectReorder(400, "하나 이상의 항목이 필요합니다.", { count: 0 });
    if (items.length > 1000)
      return rejectReorder(400, "항목이 너무 많습니다.", { count: items.length });
    for (const item of items) {
      if (!Number.isInteger(item.id) || item.id < 1 || !Number.isInteger(item.sort_order)) {
        return rejectReorder(400, "각 항목에 유효한 id와 sort_order가 필요합니다.", {
          count: items.length,
          invalid_item: item,
        });
      }
    }
    const ids = items.map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      return rejectReorder(400, "중복된 항목 id가 있습니다.", {
        count: items.length,
        requested_ids: ids,
      });
    }

    let failureContext = {};
    const result = dbRun(() => {
      const stmt = db.prepare("UPDATE sheet_template SET sort_order = ? WHERE id = ?");
      return db.transaction(() => {
        const rows = db
          .prepare(
            `
        SELECT id, year, level, parent_id
        FROM sheet_template
        WHERE id IN (${ids.map(() => "?").join(",")})
      `,
          )
          .all(...ids);
        if (rows.length !== ids.length) {
          const found = new Set(rows.map((row) => row.id));
          failureContext = {
            reason_code: "missing_ids",
            missing_ids: ids.filter((id) => !found.has(id)),
          };
          throw { status: 404, message: "항목을 찾을 수 없습니다." };
        }
        const [first] = rows;
        const sameSiblings = rows.every(
          (row) =>
            row.year === first.year &&
            row.level === first.level &&
            row.parent_id === first.parent_id,
        );
        if (!sameSiblings) {
          failureContext = {
            reason_code: "mixed_siblings",
            nodes: rows.map(({ id, year, level, parent_id }) => ({ id, year, level, parent_id })),
          };
          throw { status: 400, message: "같은 연도와 부모의 형제 항목만 함께 정렬할 수 있습니다." };
        }
        if (!isCompetitionPreparationYear(first.year)) {
          failureContext = { reason_code: "read_only_year", year: first.year };
          throw { status: 409, message: "현재 또는 다음 연도 템플릿만 수정할 수 있습니다." };
        }
        let count = 0;
        for (const item of items) {
          const update = stmt.run(item.sort_order, item.id);
          if (update.changes !== 1) {
            failureContext = {
              reason_code: "update_count_mismatch",
              id: item.id,
              changes: update.changes,
            };
            throw { status: 409, message: "템플릿 순서가 동시에 변경되었습니다. 다시 시도하세요." };
          }
          count += update.changes;
        }
        return { count, year: first.year, level: first.level, parentId: first.parent_id };
      })();
    });

    if (!result.success) {
      logger.warn(
        req,
        "template.reorder",
        {
          error: result.internalError || result.error,
          phase: "batch_preflight",
          requested_count: items.length,
          requested_ids: ids,
          ...failureContext,
        },
        "batch",
      );
      return res.status(result.status).send(result.error);
    }
    logger.log(req, "template.reorder", result.result, String(result.result.year));
    res.status(200).send();
  });

  // POST /api/sheet/template/copy - 연도간 템플릿 복사
  app.post("/api/sheet/template/copy", write.copy, async (req, res) => {
    const { from_year, to_year } = req.body;
    if (!from_year || !to_year) return res.status(400).send("from_year, to_year가 필요합니다.");

    const preflight = dbRun(() => ({
      referencedCount: db
        .prepare(
          "SELECT COUNT(*) as cnt FROM sheet_template WHERE year = ? AND level = 'item' AND json_array_length(rule_refs, '$.references') > 0",
        )
        .get(from_year).cnt,
      targetCount: db
        .prepare("SELECT COUNT(*) as cnt FROM sheet_template WHERE year = ?")
        .get(to_year).cnt,
      sourceCount: db
        .prepare("SELECT COUNT(*) as cnt FROM sheet_template WHERE year = ?")
        .get(from_year).cnt,
    }));
    if (!preflight.success) {
      logger.warn(req, "template.copy", {
        error: preflight.internalError || preflight.error,
        from_year,
        to_year,
        phase: "preflight",
      });
      return res.status(preflight.status).send(preflight.error);
    }
    if (preflight.result.targetCount > 0 || preflight.result.sourceCount === 0) {
      const message =
        preflight.result.targetCount > 0
          ? "대상 연도에 이미 템플릿이 존재합니다."
          : "원본 연도에 템플릿이 없습니다.";
      logger.warn(req, "template.copy", { error: message, from_year, to_year, phase: "preflight" });
      return res.status(400).send(message);
    }

    let targetCatalog = null;
    let catalogError = null;
    const catalogRequired = preflight.result.referencedCount > 0;
    if (catalogRequired) {
      try {
        targetCatalog = await rulesCatalog.load(Number(to_year));
      } catch (error) {
        catalogError = error;
        logger.warn(
          req,
          "template.copy",
          {
            error: error?.message || String(error),
            code: error?.code,
            phase: "rule_catalog",
            from_year,
            to_year,
          },
          `${from_year}->${to_year}`,
        );
      }
    }

    const result = dbRun(() => db.transaction(() => {
      if (db.prepare("SELECT 1 FROM sheet_template WHERE year = ? LIMIT 1").get(to_year)) {
        throw { status: 400, message: "대상 연도에 이미 템플릿이 존재합니다." };
      }
      const source = db.prepare("SELECT * FROM sheet_template WHERE year = ? ORDER BY id").all(from_year);
      if (!source.length) throw { status: 400, message: "원본 연도에 템플릿이 없습니다." };
      const { rows, statuses, reasons } = copyTemplateRows(source, Number(from_year), targetCatalog);
      insertTemplateRows(db, to_year, rows, validateStoredCalculationGraph);
      return { statuses, reasons };
    })());

    if (!result.success) {
      logger.warn(req, "template.copy", {
        error: result.internalError || result.error,
        from_year,
        to_year,
      });
      return res.status(result.status).send(result.error);
    }
    logger.log(req, "template.copy", {
      from_year,
      to_year,
      ...result.result,
      catalog_required: catalogRequired,
      catalog_available: Boolean(targetCatalog),
      catalog_error: catalogError?.code,
      ...catalogRelease(targetCatalog),
    });
    res
      .status(201)
      .json({
        from_year,
        to_year,
        ...result.result,
        catalog_required: catalogRequired,
        catalog_available: Boolean(targetCatalog),
      });
  });

  // POST /api/sheet/template/import - JSON 파일로 템플릿 가져오기
  app.post("/api/sheet/template/import", write.body, async (req, res) => {
    const { year, template } = req.body;
    if (!year || !Array.isArray(template))
      return res.status(400).send("year, template 배열이 필요합니다.");

    let rows;
    try {
      rows = importTemplateRows(template);
    } catch (error) {
      logger.warn(req, "template.import", { error: error.message, phase: "template_validation", year });
      return res.status(400).send(error.message);
    }
    let catalog = null;
    try {
      if (rows.some(row => row.rule_refs.references.length)) {
        catalog = await rulesCatalog.load(Number(year));
        for (const row of rows) {
          if (row.level !== "item") continue;
          const { status, references } = importedReference(row.rule_refs, catalog);
          row.rule_refs = { status, references };
        }
      }
    } catch (error) {
      if (error instanceof RuleCatalogError)
        return ruleCatalogFailure(req, res, "template.import", error, { year });
      return invalidRuleRefs(req, res, "template.import", error, { year });
    }

    const result = dbRun(() => db.transaction(() => {
      const replaced = db.prepare("DELETE FROM sheet_template WHERE year = ? AND level = 'category'").run(year).changes;
      insertTemplateRows(db, year, rows, validateStoredCalculationGraph);
      return { replaced };
    })());

    if (!result.success) {
      logger.warn(req, "template.import", { error: result.internalError || result.error, year });
      return res.status(result.status).send(result.error);
    }
    logger.log(req, "template.import", {
      year,
      replaced_categories: result.result.replaced,
      imported_categories: template.length,
      ...catalogRelease(catalog),
    });
    res.status(201).send();
  });
}
