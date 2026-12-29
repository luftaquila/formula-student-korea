import {
  EMPTY_RULE_REFS, parseStoredRuleRefs, refsFromRules, resolveRuleKeys,
  serializeRuleRefs, transitionRuleRefs, validateRuleRefs,
} from "../../lib/rule-refs.mjs";
import { normalizeFieldKey } from "../../lib/calculations.mjs";

export function referenceInputs(template) {
  if (!Array.isArray(template)) throw new Error("template 배열이 필요합니다.");
  const inputs = new Map();
  function visit(nodes, depth) {
    const key = ["subcategories", "groups", "items"][depth];
    for (const node of nodes) {
      if (key) {
        if (!Array.isArray(node?.[key])) throw new Error(`${key} 배열이 필요합니다.`);
        visit(node[key], depth + 1);
        continue;
      }
      if (typeof node?.field_key !== "string") throw new Error("모든 문항에 field_key가 필요합니다.");
      const field = normalizeFieldKey(node.field_key);
      if (inputs.has(field)) throw new Error("가져오기 파일에 중복 field_key가 있습니다.");
      inputs.set(field, validateRuleRefs(node.rule_refs));
    }
  }
  visit(template, 0);
  return inputs;
}

export function importedReference(input, catalog) {
  if (input.status === "verified") return transitionRuleRefs(input, catalog);
  if (!input.references.length) return { ...input, reason: input.status };
  const rules = resolveRuleKeys(catalog, input.references.map(ref => ref.rule_key));
  return { ...refsFromRules("needs_review", rules), reason: "source_needs_review" };
}

function revalidatedReference(current, catalog) {
  if (current.status === "verified") return transitionRuleRefs(current, catalog);
  if (!current.references.length) return { ...current, reason: current.status };
  const rules = current.references.map(ref => catalog.byKey.get(ref.rule_key));
  if (!rules.every(Boolean)) return { ...EMPTY_RULE_REFS, reason: "rule_key_missing" };
  return { ...refsFromRules("needs_review", rules), reason: "source_needs_review" };
}

function plan(items, decide, counts = {}) {
  const totals = { verified: 0, needs_review: 0, no_direct_rule: 0, ...counts };
  const changes = [];
  const reasons = {};
  for (const item of items) {
    const { reason, ...next } = decide(item);
    if (!next.status) {
      totals[reason]++;
      continue;
    }
    totals[next.status]++;
    reasons[reason] = (reasons[reason] || 0) + 1;
    changes.push({ item, next, reason });
  }
  return { changes, counts: totals, reasons };
}

function stale() {
  throw { status: 409, message: "템플릿이 동시에 변경되었습니다. 다시 시도하세요." };
}

export function createRuleChanges(db) {
  function itemsFor(year) {
    return db.prepare(`
      SELECT id, field_key, rule_refs FROM sheet_template
      WHERE year = ? AND level = 'item' ORDER BY field_key, id
    `).all(year);
  }

  function apply(year, { changes, counts, reasons }) {
    const update = db.prepare(`
      UPDATE sheet_template SET rule_refs = ?
      WHERE id = ? AND year = ? AND level = 'item' AND field_key = ? AND rule_refs = ?
    `);
    for (const { item, next } of changes) {
      const serialized = serializeRuleRefs(next, year);
      if (item.rule_refs === serialized) continue;
      if (update.run(serialized, item.id, year, item.field_key, item.rule_refs).changes !== 1) stale();
    }
    return { counts, reasons };
  }

  const replace = db.transaction((year, expected, resolved) => {
    const items = itemsFor(year);
    if (items.length !== expected.length || items.some((row, i) =>
      row.id !== expected[i].id || row.field_key !== expected[i].field_key ||
      row.rule_refs !== expected[i].rule_refs || !resolved.has(row.field_key))) stale();
    return apply(year, plan(items, row => resolved.get(row.field_key)));
  });

  const sync = db.transaction((fromYear, toYear, catalog) => {
    const source = new Map(itemsFor(fromYear).filter(row => row.field_key).map(row => [row.field_key, row]));
    const targets = itemsFor(toYear).filter(row => row.field_key);
    if (!source.size || !targets.length) throw { status: 400, message: "동기화할 원본 또는 대상 템플릿이 없습니다." };
    const result = plan(targets, row => {
      const current = parseStoredRuleRefs(row.rule_refs, toYear);
      if (current.status !== "needs_review") return { reason: "skipped_verified" };
      const original = source.get(row.field_key);
      if (!original) return { reason: "missing_field_key" };
      return transitionRuleRefs(parseStoredRuleRefs(original.rule_refs, fromYear), catalog);
    }, { skipped_verified: 0, missing_field_key: 0 });
    return apply(toYear, result);
  });

  const revalidate = db.transaction((year, catalog) => {
    const result = plan(itemsFor(year), row =>
      revalidatedReference(parseStoredRuleRefs(row.rule_refs, year), catalog));
    result.counts.changed = result.reasons.content_changed || 0;
    result.counts.missing = result.reasons.rule_key_missing || 0;
    return apply(year, result);
  });

  return { itemsFor, replace, sync, revalidate };
}
