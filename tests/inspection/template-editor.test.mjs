import test from "node:test";
import assert from "node:assert/strict";
import { ref, effectScope } from "vue";
import { useRuleSearch } from "../../competition/modules/inspection/web/src/composables/useRuleSearch.js";
import { useTemplateImport } from "../../competition/modules/inspection/web/src/composables/useTemplateImport.js";
import { importTemplateRows } from "../../competition/modules/inspection/server/services/template-rows.mjs";
import { readFileSync } from "node:fs";

test("the shipped template passes structural, calculation and reference preflight", () => {
  const file = new URL("../../.github/inspection-template-2026.json", import.meta.url);
  const tree = JSON.parse(readFileSync(file));
  const rows = importTemplateRows(tree);
  assert.equal(rows.filter(row => row.level === "category").length, tree.length);
  assert.ok(rows.some(row => row.level === "item" && row.rule_refs.status === "verified"));
});

test("template and reference file selection survive cancellation and never follow a year switch", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const year = ref(2026);
  const requests = [], prompts = [], applied = [];
  let approved = true;
  let pending = null;
  const importer = scope.run(() => useTemplateImport(year, {
    replace: async y => { requests.push(["replace", y]); await pending; },
    link: async y => { requests.push(["link", y]); return { counts: { verified: 1 } }; },
    confirm: message => { prompts.push(message); return approved; },
    success() {},
    error: assert.fail,
    reload: linksOnly => applied.push(linksOnly),
  }));
  const file = { name: "test.json", text: async () => "[]" };
  for (const linksOnly of [true, false]) {
    await importer.select(linksOnly)(null);
    const read = Promise.withResolvers();
    const selection = importer.select(linksOnly)({ ...file, text: () => read.promise });
    year.value = 2027;
    year.value = 2026;
    read.resolve("[]");
    await selection;
  }
  assert.equal(prompts.length, 0);
  approved = false;
  await importer.select(false)(file);
  assert.deepEqual(requests, []);
  approved = true;
  const done = Promise.withResolvers();
  pending = done.promise;
  const commit = importer.select(false)(file);
  await Promise.resolve();
  assert.equal(importer.importing.value, true);
  year.value = 2027;
  await importer.select(true)(file);
  done.resolve();
  await commit;
  assert.deepEqual(requests, [["replace", 2026], ["link", 2027]]);
  assert.deepEqual(applied, [true]);
  assert.match(prompts.at(-1), /2027.*test\.json/);
  assert.match(prompts.at(-2), /2026.*test\.json/);
});

test("only the active item, document and query own search results, selections and conflicts", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const year = ref(2026);
  const searches = [], errors = [], saved = [];
  const editor = scope.run(() => useRuleSearch(year, {
    search(...args) {
      const task = Promise.withResolvers();
      searches.push({ ...task, args });
      return task.promise;
    },
    async update() {
      throw Object.assign(new Error("conflict"), {
        status: 409, data: { code: "INSPECTION_STALE_WRITE", current: { rule_refs: { status: "no_direct_rule" } } },
      });
    },
    saved: (...args) => saved.push(args),
    error: message => errors.push(message),
    dismiss() {},
  }));
  const first = editor.open({ id: 1, name: "A" });
  editor.selectedRuleKeys.value = ["old-key"];
  editor.ruleQuery.value = "B";
  const second = editor.runRuleSearch();
  searches[1].resolve({ rules: ["B"] });
  await second;
  searches[0].resolve({ rules: ["A"] });
  await first;
  assert.deepEqual(editor.ruleResults.value, ["B"]);
  assert.deepEqual(editor.selectedRuleKeys.value, ["old-key"]);
  const old = editor.runRuleSearch();
  editor.ruleDocument.value = "formula-technical";
  assert.equal(editor.ruleSearching.value, false);
  searches[2].reject(new Error("retired"));
  await old;
  assert.deepEqual(editor.ruleResults.value, []);
  assert.deepEqual(errors, []);
  const lookup = editor.runRuleSearch();
  assert.deepEqual(searches[3].args, [2026, "formula-technical", "B"]);
  editor.close();
  const item = { id: 2, name: "C" };
  const next = editor.open(item);
  searches[3].resolve({ rules: ["old"] });
  await lookup;
  assert.equal(editor.ruleSearching.value, true);
  assert.deepEqual(editor.selectedRuleKeys.value, []);
  searches[4].resolve({ rules: ["C"] });
  await next;
  await editor.saveRuleStatus("needs_review");
  assert.deepEqual(saved, [[item, { status: "no_direct_rule" }, true]]);
  assert.deepEqual(errors, ["conflict"]);
  assert.equal(editor.item.value, null);
  const last = editor.open(item);
  year.value = 2027;
  searches[5].resolve({ rules: ["old"] });
  await last;
  assert.deepEqual(editor.ruleResults.value, []);
});
