import { randomUUID } from "node:crypto";
import {
  normalizeFieldKey, serializeCalculationConfig, validateCalculationGraph,
} from "../../lib/calculations.mjs";
import {
  EMPTY_RULE_REFS, parseStoredRuleRefs, serializeRuleRefs, transitionRuleRefs, validateRuleRefs,
} from "../../lib/rule-refs.mjs";
import { normalizeExcludedTypes, TEMPLATE_ANSWER_TYPES, TEMPLATE_LEVELS } from "./templates.mjs";

const children = ["subcategories", "groups", "items"];

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function inputRow(node, level, sortOrder) {
  if (!node || typeof node !== "object" || Array.isArray(node) ||
      typeof node.name !== "string" || !node.name.trim()) invalid("각 노드의 이름이 필요합니다.");
  if (!TEMPLATE_LEVELS.includes(level) || (node.level !== undefined && node.level !== level)) {
    invalid("올바르지 않은 level 값입니다.");
  }
  const item = level === "item";
  if (node.answer_type !== undefined && !(item
    ? TEMPLATE_ANSWER_TYPES.includes(node.answer_type) : node.answer_type === null)) {
    invalid("올바르지 않은 answer_type 값입니다.");
  }
  if (node.remarks !== undefined && typeof node.remarks !== "string") invalid("비고는 문자열이어야 합니다.");
  if (node.unit !== undefined && typeof node.unit !== "string") invalid("단위는 문자열이어야 합니다.");
  if (node.pdf_include !== undefined && ![0, 1, true, false].includes(node.pdf_include)) {
    invalid("올바르지 않은 pdf_include 값입니다.");
  }
  const excluded = node.excluded_types === undefined ? "" : normalizeExcludedTypes(node.excluded_types);
  if (excluded === null || (level !== "category" && excluded && excluded !== "[]")) {
    invalid("올바르지 않은 excluded_types 값입니다.");
  }
  if (!item && (node.calculation != null || node.rule_refs !== undefined || node.field_key)) {
    invalid("문항에만 계산식과 규정 연결, 문항 키를 설정할 수 있습니다.");
  }
  if (item && node.field_key !== undefined && typeof node.field_key !== "string") {
    invalid("올바르지 않은 문항 키입니다.");
  }
  const answerType = item ? node.answer_type ?? "passfail" : null;
  if (node.calculation != null && answerType !== "number") invalid("숫자 문항에만 계산을 설정할 수 있습니다.");
  return {
    level, sort_order: sortOrder, name: node.name, answer_type: answerType,
    remarks: node.remarks ?? "", unit: node.unit ?? "", pdf_include: Number(node.pdf_include ?? 1),
    excluded_types: level === "category" ? excluded : "",
    field_key: item ? normalizeFieldKey(node.field_key ?? `item-${randomUUID()}`) : "",
    calculation: serializeCalculationConfig(node.calculation),
    rule_refs: node.rule_refs === undefined ? EMPTY_RULE_REFS : validateRuleRefs(node.rule_refs),
  };
}

export function newTemplateRow(input) {
  const { field_key, rule_refs, ...node } = input;
  const row = inputRow(node, input.level, input.sort_order ?? 0);
  return { ...row, parent_id: input.parent_id ?? null };
}

export function importTemplateRows(template) {
  const rows = [];
  function visit(nodes, depth, parentId) {
    if (!Array.isArray(nodes)) invalid("하위 항목은 배열이어야 합니다.");
    nodes.forEach((node, order) => {
      const row = inputRow(node, TEMPLATE_LEVELS[depth], order);
      const key = children[depth];
      if (children.some(child => child !== key && Object.hasOwn(node, child))) {
        invalid("템플릿의 하위 항목 단계가 올바르지 않습니다.");
      }
      row.id = rows.length + 1;
      row.parent_id = parentId;
      rows.push(row);
      if (key) visit(node[key] === undefined ? [] : node[key], depth + 1, row.id);
    });
  }
  visit(template, 0, null);
  validateCalculationGraph(rows.filter(row => row.level === "item"));
  return rows;
}

export function copyTemplateRows(source, year, catalog) {
  const reasons = {};
  const statuses = { verified: 0, needs_review: 0, no_direct_rule: 0 };
  const rows = source.map((row) => {
    if (row.level !== "item") return { ...row, rule_refs: EMPTY_RULE_REFS };
    const refs = parseStoredRuleRefs(row.rule_refs, year);
    let next;
    if (refs.status === "no_direct_rule") next = { ...refs, reason: "no_direct_rule" };
    else if (catalog) next = transitionRuleRefs(refs, catalog);
    else next = { ...EMPTY_RULE_REFS, reason: "catalog_unavailable" };
    const { reason, ...value } = next;
    statuses[value.status]++;
    reasons[reason] = (reasons[reason] || 0) + 1;
    return { ...row, rule_refs: value };
  });
  // Migrated parent IDs need not precede their children in insertion order.
  rows.sort((a, b) => TEMPLATE_LEVELS.indexOf(a.level) - TEMPLATE_LEVELS.indexOf(b.level));
  return { rows, reasons, statuses };
}

// All callers hold the write transaction. Only single-node creation may refer
// to a parent already in the target year. Copy/import IDs are local to the batch.
export function insertTemplateRows(db, year, rows, validateStoredCalculationGraph) {
  const insert = db.prepare(`
    INSERT INTO sheet_template (year, level, parent_id, sort_order, name, answer_type,
      remarks, unit, pdf_include, excluded_types, field_key, calculation, rule_refs)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const parents = new Map();
  let id;
  for (const row of rows) {
    const depth = TEMPLATE_LEVELS.indexOf(row.level);
    let parent = null;
    if (row.parent_id != null) {
      parent = row.id == null
        ? db.prepare("SELECT id, level FROM sheet_template WHERE id = ? AND year = ?").get(row.parent_id, year)
        : parents.get(row.parent_id);
    }
    if (depth < 0 || (depth === 0 ? row.parent_id != null : parent?.level !== TEMPLATE_LEVELS[depth - 1])) {
      invalid("같은 연도의 바로 위 단계에 속하는 상위 항목이 필요합니다.");
    }
    id = insert.run(
      year, row.level, parent?.id ?? null, row.sort_order, row.name, row.answer_type,
      row.remarks ?? "", row.unit ?? "", row.pdf_include ?? 1, row.excluded_types ?? "",
      row.field_key ?? "", row.calculation ?? "", serializeRuleRefs(row.rule_refs, Number(year)),
    ).lastInsertRowid;
    if (row.id != null) parents.set(row.id, { id, level: row.level });
  }
  validateStoredCalculationGraph(year);
  return id;
}
