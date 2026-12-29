import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeAuthCookie, useTestApp } from "../helpers/test-utils.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { parseRuleDocument } from "../../competition/modules/inspection/index.mjs";
import { startInspection } from "./fixture.mjs";

const YEAR = currentCompetitionYear();
const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;
const PDF_HASH = `sha256:${"c".repeat(64)}`;
const chiefCookie = makeAuthCookie({
  email: "rules-manager@test.com", name: "Rules Manager", role: "official",
  permissions: ["inspection.manage", "inspection.operate"],
});
const officialCookie = makeAuthCookie({
  email: "rules-operator@test.com", name: "Rules Operator", role: "official",
  permissions: ["inspection.operate"],
});

function catalogPayload(hash = HASH_A, clauseId = "formula-technical-10-9") {
  return {
    manifest: {
      schema_version: 2,
      latest_edition: YEAR,
      deployment: { site_tag: "site-20260904-v1", source_commit: "a".repeat(40) },
      documents: [{
        edition: YEAR,
        revision: 2,
        version: `${YEAR}-v2`,
        release_tag: `formula-technical-${YEAR}-v2`,
        document_digest: `sha256:${"d".repeat(64)}`,
        document: "formula-technical",
        title: "차량기술규정",
        short_title: "기술",
        effective_date: `${YEAR}-01-01`,
        web_path: `${YEAR}/formula-technical/`,
        pdf_path: `${YEAR}/formula-technical/rules.pdf`,
        index_path: `${YEAR}/formula-technical/rules-index.json`,
        source: {
          status: "verified",
          post_id: 1,
          published_date: `${YEAR}-01-01`,
          post_url: "https://www.ksae.org/jajak/bbs/?number=1",
          pdf_hash: PDF_HASH,
        },
      }],
    },
    index: {
      schema_version: 2,
      edition: YEAR,
      document: "formula-technical",
      rules: [{
        id: clauseId,
        year: YEAR,
        edition: YEAR,
        document: "formula-technical",
        citation: clauseId.endsWith("10-9") ? "제10조 9항" : "제12조 1항",
        text: "제동등을 장착해야 한다.",
        href: `#${clauseId}`,
        content_hash: hash,
        rule_key: "formula-technical.brake-light",
      }, {
        id: "formula-technical-48",
        year: YEAR,
        edition: YEAR,
        document: "formula-technical",
        citation: "제48조",
        text: "차량은 접지 기준을 충족해야 한다.",
        href: "#formula-technical-48",
        content_hash: HASH_B,
        rule_key: "formula-technical.grounding",
      }],
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

let payload, catalogUnavailable, catalogNow, rulesFetchGate;
let rulePageMode, rulePageFetches, rulePageParses;

const RULE_PAGE_HTML = `<main>
  <div id="formula-technical-10-9"><p>제동등을 장착해야 한다.</p></div>
  <div>${"규정집의 다른 본문 ".repeat(1000)}</div>
  <h2 id="formula-technical-48">제48조</h2>
  <p>차량은 접지 기준을 충족해야 한다.</p>
  <h2 id="formula-technical-49">제49조</h2>
</main>`;
const rulesFetch = async (url) => {
  if (catalogUnavailable) throw new Error("injected catalog outage");
  if (String(url).endsWith(`/${YEAR}/formula-technical/`)) {
    rulePageFetches += 1;
    if (rulePageMode === "not-html") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (rulePageMode === "oversized") {
      return new Response("<main></main>", {
        status: 200,
        headers: { "content-type": "text/html", "content-length": String(2 * 1024 * 1024 + 1) },
      });
    }
    return new Response(RULE_PAGE_HTML, { status: 200, headers: { "content-type": "text/html" } });
  }
  if (rulesFetchGate && String(url).endsWith("rules-manifest.json")) {
    const gate = rulesFetchGate;
    rulesFetchGate = null;
    gate.started.resolve();
    await gate.release.promise;
  }
  return new Response(JSON.stringify(
    String(url).endsWith("rules-manifest.json") ? payload.manifest : payload.index,
  ), { status: 200, headers: { "content-type": "application/json" } });
};

const fixture = useTestApp(() => startInspection({
  rulesBaseUrl: "https://rules.test/fsk-rules/",
  rulesFetch,
  ruleDocumentParser: (source) => {
    rulePageParses += 1;
    return parseRuleDocument(source);
  },
  rulesCatalogOptions: { now: () => catalogNow, ttlMs: 100 },
}), { perTest: true });

let created, baseUrl, client, ids;
beforeEach(() => {
  ({ service: created, baseUrl, client } = fixture);
  payload = catalogPayload();
  catalogUnavailable = false;
  catalogNow = 0;
  rulesFetchGate = null;
  rulePageMode = "ok";
  rulePageFetches = 0;
  rulePageParses = 0;
  const db = created.db;
  const category = db.prepare("INSERT INTO sheet_template (year, level, name) VALUES (?, 'category', '기술검차')").run(YEAR).lastInsertRowid;
  const subcategory = db.prepare("INSERT INTO sheet_template (year, level, parent_id, name) VALUES (?, 'subcategory', ?, '전기')").run(YEAR, category).lastInsertRowid;
  const group = db.prepare("INSERT INTO sheet_template (year, level, parent_id, name) VALUES (?, 'group', ?, '등화')").run(YEAR, subcategory).lastInsertRowid;
  const first = db.prepare("INSERT INTO sheet_template (year, level, parent_id, name, answer_type, field_key) VALUES (?, 'item', ?, '제동등', 'passfail', 'brake-light')").run(YEAR, group).lastInsertRowid;
  const second = db.prepare("INSERT INTO sheet_template (year, level, parent_id, name, answer_type, field_key) VALUES (?, 'item', ?, '운영 확인', 'text', 'operations-check')").run(YEAR, group).lastInsertRowid;
  db.prepare("INSERT INTO sheet_answer (year, team_num, item_id, value, memo) VALUES (?, 1, ?, 'PASS', 'keep')").run(YEAR, first);
  ids = { category, subcategory, group, first: Number(first), second: Number(second) };
});

async function linkBrakeLight() {
  const saved = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
    cookie: chiefCookie,
    body: {
      expected_rule_refs: { status: "needs_review", references: [] },
      status: "verified",
      rule_keys: ["formula-technical.brake-light"],
      references: [{ clause_id: "https://evil.test/" }],
    },
  });
  assert.equal(saved.status, 200);
  return saved.json();
}

describe("inspection rule reference API", () => {
  it("allows officials to search the sanitized keyed catalog", async () => {
    const response = await client.get(`/api/sheet/rules/search?year=${YEAR}&q=%EC%A0%9C%EB%8F%99`, { cookie: officialCookie });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.rules.length, 1);
    assert.equal(body.rules[0].rule_key, "formula-technical.brake-light");
    assert.equal("url" in body.rules[0], false);
  });

  it("rejects a competition year above the shared valid range before loading the catalog", async () => {
    catalogUnavailable = true;
    try {
      const response = await client.get("/api/sheet/rules/search?year=2100", { cookie: officialCookie });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "INVALID_YEAR");
    } finally {
      catalogUnavailable = false;
    }
  });

  it("requires inspection.manage and resolves authoritative metadata when linking an item", async () => {
    const denied = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
      cookie: officialCookie,
      body: { status: "verified", rule_keys: ["formula-technical.brake-light"] },
    });
    assert.equal(denied.status, 403);

    const missingExpected = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
      cookie: chiefCookie,
      body: { status: "verified", rule_keys: ["formula-technical.brake-light"] },
    });
    assert.equal(missingExpected.status, 400);

    const refs = await linkBrakeLight();
    assert.equal(refs.references[0].clause_id, "formula-technical-10-9");

    const tree = await (await client.get(`/api/sheet/template?year=${YEAR}`, { cookie: officialCookie })).json();
    assert.deepEqual(tree[0].subcategories[0].groups[0].items[0].rule_refs, refs);
  });

  it("rejects a stale rule-reference edit without overwriting the winner", async () => {
    await linkBrakeLight();
    const expected = JSON.parse(created.db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.first).rule_refs);
    const winner = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
      cookie: chiefCookie,
      body: { expected_rule_refs: expected, status: "no_direct_rule", rule_keys: [] },
    });
    assert.equal(winner.status, 200);
    const current = await winner.json();

    const stale = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
      cookie: chiefCookie,
      body: {
        expected_rule_refs: expected,
        status: "verified",
        rule_keys: ["formula-technical.brake-light"],
      },
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), {
      code: "INSPECTION_STALE_WRITE",
      message: "다른 사용자가 먼저 수정했습니다. 새로고침 후 다시 시도하세요.",
      current: { rule_refs: current },
    });
    assert.deepEqual(
      JSON.parse(created.db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.first).rule_refs),
      current,
    );

    const restored = await client.put(`/api/sheet/template/${ids.first}/rule-refs`, {
      cookie: chiefCookie,
      body: {
        expected_rule_refs: current,
        status: "verified",
        rule_keys: ["formula-technical.brake-light"],
      },
    });
    assert.equal(restored.status, 200);
  });

  it("redirects a verified key and serves bounded, extracted rule content", async () => {
    await linkBrakeLight();
    const response = await fetch(`${baseUrl}/api/sheet/rule-link/${ids.first}/0`, {
      headers: { cookie: officialCookie },
      redirect: "manual",
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"),
      `https://rules.test/fsk-rules/${YEAR}/formula-technical/#formula-technical-10-9`);

    const fetchesBeforeFailures = rulePageFetches;
    rulePageMode = "not-html";
    const wrongType = await client.get(`/api/sheet/rule-content/${ids.first}`, { cookie: officialCookie });
    assert.equal(wrongType.status, 503);
    assert.equal((await wrongType.json()).code, "RULE_CONTENT_UNAVAILABLE");
    assert.equal(rulePageFetches, fetchesBeforeFailures + 1);

    rulePageMode = "oversized";
    const oversized = await client.get(`/api/sheet/rule-content/${ids.first}`, { cookie: officialCookie });
    assert.equal(oversized.status, 503);
    assert.equal((await oversized.json()).code, "RULE_CONTENT_UNAVAILABLE");
    assert.equal(rulePageFetches, fetchesBeforeFailures + 2, "failed responses are not cached");

    const db = created.db;
    const firstBefore = db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.first).rule_refs;
    const secondBefore = db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.second).rule_refs;
    const grounding = {
      edition: YEAR,
      document: "formula-technical",
      rule_key: "formula-technical.grounding",
      clause_id: "formula-technical-48",
      citation: "제48조",
      source_hash: HASH_B,
      release_tag: `formula-technical-${YEAR}-v2`,
    };
    try {
      const firstRefs = JSON.parse(firstBefore);
      firstRefs.references.push(grounding);
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(JSON.stringify(firstRefs), ids.first);
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(JSON.stringify({
        status: "verified", references: [grounding],
      }), ids.second);

      rulePageMode = "ok";
      const fetchesBeforeSuccess = rulePageFetches;
      const parsesBeforeSuccess = rulePageParses;
      const content = await client.get(`/api/sheet/rule-content/${ids.first}`, { cookie: officialCookie });
      assert.equal(content.status, 200);
      assert.match(content.headers.get("content-type"), /^application\/json/);
      const rawBody = await content.text();
      const body = JSON.parse(rawBody);
      assert.equal(body.rules.length, 2);
      assert.equal(rulePageFetches, fetchesBeforeSuccess + 1, "same-document references share one upstream fetch");
      assert.equal(rulePageParses, parsesBeforeSuccess + 1, "same-document references share one parsed AST");
      assert.match(body.rules[0].content_html, /제동등을 장착해야 한다/);
      assert.match(body.rules[1].content_html, /<h2 id="formula-technical-48">제48조<\/h2>/);
      assert.doesNotMatch(rawBody, /규정집의 다른 본문/);

      const anotherItem = await client.get(`/api/sheet/rule-content/${ids.second}`, { cookie: officialCookie });
      assert.equal(anotherItem.status, 200);
      assert.equal((await anotherItem.json()).rules.length, 1);
      assert.equal(rulePageFetches, fetchesBeforeSuccess + 1, "the released document is cached across items");
      assert.equal(rulePageParses, parsesBeforeSuccess + 2, "each request parses a cached document only once");
    } finally {
      rulePageMode = "ok";
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(firstBefore, ids.first);
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(secondBefore, ids.second);
    }
  });

  it("imports only rule references atomically by the exact field-key set", async () => {
    const template = [{
      name: "ignored structure name",
      export_note: "x".repeat(120 * 1024),
      subcategories: [{ name: "ignored", groups: [{ name: "ignored", items: [
        {
          field_key: "brake-light",
          rule_refs: {
            status: "verified",
            references: [{
              edition: YEAR,
              document: "formula-technical",
              rule_key: "formula-technical.brake-light",
              clause_id: "formula-technical-wrong",
              citation: "가짜 인용",
              source_hash: HASH_A,
            }],
          },
        },
        { field_key: "operations-check", rule_refs: { status: "no_direct_rule", references: [] } },
      ] }] }],
    }];
    const imported = await client.post("/api/sheet/template/rule-refs/import", {
      cookie: chiefCookie, body: { year: YEAR, template },
    });
    assert.equal(imported.status, 200);
    assert.deepEqual((await imported.json()).counts, { verified: 1, needs_review: 0, no_direct_rule: 1 });
    const stored = created.db.prepare("SELECT name, rule_refs FROM sheet_template WHERE id = ?").get(ids.first);
    assert.equal(stored.name, "제동등");
    assert.equal(JSON.parse(stored.rule_refs).references[0].source_hash, HASH_A);
    assert.deepEqual(created.db.prepare("SELECT value, memo FROM sheet_answer WHERE item_id = ?").get(ids.first), { value: "PASS", memo: "keep" });

    const incomplete = structuredClone(template);
    incomplete[0].subcategories[0].groups[0].items.pop();
    const rejected = await client.post("/api/sheet/template/rule-refs/import", {
      cookie: chiefCookie, body: { year: YEAR, template: incomplete },
    });
    assert.equal(rejected.status, 400);
    assert.equal(JSON.parse(created.db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.second).rule_refs).status, "no_direct_rule");
  });

  it("downgrades a same-edition verified import when the clause content hash changed", async () => {
    const db = created.db;
    const before = db.prepare(
      "SELECT id, rule_refs FROM sheet_template WHERE id IN (?, ?) ORDER BY id",
    ).all(ids.first, ids.second);
    const template = [{ subcategories: [{ groups: [{ items: [
      {
        field_key: "brake-light",
        rule_refs: {
          status: "verified",
          references: [{
            edition: YEAR,
            document: "formula-technical",
            rule_key: "formula-technical.brake-light",
            clause_id: "formula-technical-10-9",
            citation: "제10조 9항",
            source_hash: HASH_B,
            release_tag: `formula-technical-${YEAR}-v1`,
          }],
        },
      },
      { field_key: "operations-check", rule_refs: { status: "no_direct_rule", references: [] } },
    ] }] }] }];

    try {
      const response = await client.post("/api/sheet/template/rule-refs/import", {
        cookie: chiefCookie, body: { year: YEAR, template },
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).counts, { verified: 0, needs_review: 1, no_direct_rule: 1 });
      const stored = JSON.parse(db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.first).rule_refs);
      assert.equal(stored.status, "needs_review");
      assert.equal(stored.references[0].source_hash, HASH_A);
      assert.equal(stored.references[0].release_tag, `formula-technical-${YEAR}-v2`);
    } finally {
      const restore = db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?");
      for (const row of before) restore.run(row.rule_refs, row.id);
    }
  });

  it("preserves a concurrent review under the same key while an import reads the catalog", { timeout: 5000 }, async () => {
    const db = created.db;
    const before = db.prepare("SELECT id, rule_refs FROM sheet_template WHERE id IN (?, ?)").all(ids.first, ids.second);
    const gate = { started: deferred(), release: deferred() };
    const template = [{ subcategories: [{ groups: [{ items: [
      { field_key: "brake-light", rule_refs: { status: "verified", references: [{
        edition: YEAR, document: "formula-technical", rule_key: "formula-technical.brake-light",
        clause_id: "formula-technical-10-9", citation: "제10조 9항", source_hash: HASH_A,
      }] } },
      { field_key: "operations-check", rule_refs: { status: "needs_review", references: [] } },
    ] }] }] }];
    const update = db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?");
    const concurrent = JSON.stringify({ status: "no_direct_rule", references: [] });
    update.run(JSON.stringify({ status: "needs_review", references: [] }), ids.second);
    catalogNow += 101;
    rulesFetchGate = gate;
    try {
      const pending = client.post("/api/sheet/template/rule-refs/import", {
        cookie: chiefCookie, body: { year: YEAR, template },
      });
      await gate.started.promise;
      update.run(concurrent, ids.second);
      gate.release.resolve();
      assert.equal((await pending).status, 409);
      const read = db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?");
      assert.equal(read.get(ids.second).rule_refs, concurrent);
      assert.equal(read.get(ids.first).rule_refs, before.find(row => row.id === ids.first).rule_refs);
    } finally {
      gate.release.resolve();
      rulesFetchGate = null;
      for (const row of before) update.run(row.rule_refs, row.id);
    }
  });

  it("rejects a reference-only import when the field-key set changes during catalog loading", { timeout: 5000 }, async () => {
    const db = created.db;
    const gate = { started: deferred(), release: deferred() };
    const template = [{ subcategories: [{ groups: [{ items: [
      {
        field_key: "brake-light",
        rule_refs: {
          status: "verified",
          references: [{
            edition: YEAR,
            document: "formula-technical",
            rule_key: "formula-technical.brake-light",
            clause_id: "formula-technical-10-9",
            citation: "제10조 9항",
            source_hash: HASH_A,
          }],
        },
      },
      { field_key: "operations-check", rule_refs: { status: "no_direct_rule", references: [] } },
    ] }] }] }];
    let concurrentItemId = null;

    catalogNow += 101;
    rulesFetchGate = gate;
    try {
      const pendingImport = client.post("/api/sheet/template/rule-refs/import", {
        cookie: chiefCookie, body: { year: YEAR, template },
      });
      await gate.started.promise;
      concurrentItemId = Number(db.prepare(`INSERT INTO sheet_template
        (year, level, parent_id, name, answer_type, field_key)
        VALUES (?, 'item', ?, '동시 추가 문항', 'passfail', 'concurrent-item')`
      ).run(YEAR, ids.group).lastInsertRowid);
      gate.release.resolve();

      const response = await pendingImport;
      assert.equal(response.status, 409);
      assert.deepEqual(
        JSON.parse(db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(concurrentItemId).rule_refs),
        { status: "needs_review", references: [] },
      );
    } finally {
      gate.release.resolve();
      rulesFetchGate = null;
      if (concurrentItemId !== null) db.prepare("DELETE FROM sheet_template WHERE id = ?").run(concurrentItemId);
    }
  });

  it("downgrades changed content during explicit revalidation and then denies redirect", async () => {
    await linkBrakeLight();
    payload = catalogPayload(HASH_B, "formula-technical-12-1");
    const response = await client.post("/api/sheet/template/rule-refs/revalidate", {
      cookie: chiefCookie, body: { year: YEAR },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.changed, 1);
    const refs = JSON.parse(created.db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.first).rule_refs);
    assert.equal(refs.status, "needs_review");
    assert.equal(refs.references[0].clause_id, "formula-technical-12-1");

    const denied = await fetch(`${baseUrl}/api/sheet/rule-link/${ids.first}/0`, {
      headers: { cookie: officialCookie }, redirect: "manual",
    });
    assert.equal(denied.status, 409);
  });

  it("syncs only undecided targets by stable field key", async () => {
    payload = catalogPayload(HASH_B, "formula-technical-12-1");
    const sourceRefs = {
      status: "verified",
      references: [{
        edition: YEAR - 1,
        document: "formula-technical",
        rule_key: "formula-technical.brake-light",
        clause_id: "formula-technical-9-4",
        citation: "제9조 4항",
        source_hash: HASH_B,
      }],
    };
    created.db.prepare(`INSERT INTO sheet_template
      (year, level, name, answer_type, field_key, rule_refs)
      VALUES (?, 'item', '이전 연도 운영 확인', 'text', 'operations-check', ?)`
    ).run(YEAR - 1, JSON.stringify(sourceRefs));
    created.db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?")
      .run(JSON.stringify({ status: "needs_review", references: [] }), ids.second);

    const response = await client.post("/api/sheet/template/rule-refs/sync", {
      cookie: chiefCookie,
      body: { from_year: YEAR - 1, to_year: YEAR },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.verified, 1);
    const synced = JSON.parse(created.db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.second).rule_refs);
    assert.equal(synced.status, "verified");
    assert.equal(synced.references[0].clause_id, "formula-technical-12-1");

    const again = await client.post("/api/sheet/template/rule-refs/sync", {
      cookie: chiefCookie,
      body: { from_year: YEAR - 1, to_year: YEAR },
    });
    assert.equal((await again.json()).counts.skipped_verified >= 1, true);
  });

  it("renders a readable page when a browser opens a link that is not verified", async () => {
    const db = created.db;
    const before = db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.second).rule_refs;
    db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?")
      .run(JSON.stringify({ status: "needs_review", references: [] }), ids.second);
    try {
      const response = await client.get(`/api/sheet/rule-link/${ids.second}/0`, {
        cookie: officialCookie, headers: { accept: "text/html,application/xhtml+xml" },
      });
      assert.equal(response.status, 409);
      assert.match(response.headers.get("content-type"), /text\/html/);
      assert.match(await response.text(), /검토 중/);

      const api = await client.get(`/api/sheet/rule-link/${ids.second}/0`, { cookie: officialCookie });
      assert.equal(api.status, 409);
      assert.deepEqual(await api.json(), {
        code: "RULE_REFERENCE_NOT_VERIFIED", message: "이 문항의 규정 연결은 아직 검토 중입니다.",
      });
    } finally {
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(before, ids.second);
    }
  });

  it("accepts large bodies only on the import routes", async () => {
    const filler = "x".repeat(300 * 1024);
    const rejected = await client.post("/api/sheet/template/reorder", {
      cookie: chiefCookie, body: { items: [], filler },
    });
    assert.equal(rejected.status, 413);

    const parsed = await client.post("/api/sheet/template/rule-refs/import", {
      cookie: chiefCookie, body: { year: YEAR, template: [], filler },
    });
    assert.equal(parsed.status, 400, "the body was parsed and rejected by validation, not by size");
  });

  it("keeps stored data readable when one item's rule_refs is corrupt", async () => {
    const db = created.db;
    const before = db.prepare("SELECT rule_refs FROM sheet_template WHERE id = ?").get(ids.second).rule_refs;
    db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?")
      .run(JSON.stringify({ status: "verified", references: [] }), ids.second);
    try {
      const response = await client.get(`/api/sheet/template?year=${YEAR}`, { cookie: officialCookie });
      assert.equal(response.status, 200);
      const items = (await response.json()).flatMap((category) => category.subcategories.flatMap((sub) => sub.groups.flatMap((group) => group.items)));
      assert.deepEqual(items.find((item) => item.id === ids.second).rule_refs, { status: "needs_review", references: [] });
      const warning = db.prepare(`SELECT detail FROM logs
        WHERE action = 'template.read' AND level = 'warn' ORDER BY id DESC LIMIT 1`).get();
      assert.equal(JSON.parse(warning.detail).item_id, ids.second);
    } finally {
      db.prepare("UPDATE sheet_template SET rule_refs = ? WHERE id = ?").run(before, ids.second);
    }
  });

  it("fails closed and audits an unavailable catalog without affecting readiness", async () => {
    catalogUnavailable = true;
    try {
      const response = await client.post("/api/sheet/template/rule-refs/revalidate", {
        cookie: chiefCookie, body: { year: YEAR },
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, "RULE_CATALOG_UNAVAILABLE");
      const health = await client.get("/api/health");
      assert.equal(health.status, 200);
      const warning = created.db.prepare(`SELECT detail FROM logs
        WHERE action = 'template.rule_refs.revalidate' AND level = 'warn' ORDER BY id DESC LIMIT 1`).get();
      assert.equal(JSON.parse(warning.detail).phase, "rule_catalog");
    } finally {
      catalogUnavailable = false;
    }
  });

  it("follows stable keys when a template exported from another year is imported", async () => {
    // Pin the catalog the import will see: brake-light now lives at 제12조 1항 with HASH_B.
    payload = catalogPayload(HASH_B, "formula-technical-12-1");
    assert.equal((await client.post("/api/sheet/template/rule-refs/revalidate", { cookie: chiefCookie, body: { year: YEAR } })).status, 200);
    const reference = (source_hash, edition = YEAR - 1) => ({
      edition, document: "formula-technical", rule_key: "formula-technical.brake-light",
      clause_id: "formula-technical-9-9", citation: "제9조 9항", source_hash,
    });
    const template = [{
      name: "기술검차", subcategories: [{ name: "전기", groups: [{ name: "등화", items: [
        { name: "제동등", answer_type: "passfail", field_key: "brake-light",
          rule_refs: { status: "verified", references: [reference(HASH_B)] } },
        { name: "제동등 면적", answer_type: "passfail", field_key: "brake-light-area",
          rule_refs: { status: "verified", references: [reference(HASH_A)] } },
        { name: "운영 확인", answer_type: "text", field_key: "operations-check",
          rule_refs: { status: "needs_review", references: [] } },
        { name: "동일 연도 구판", answer_type: "passfail", field_key: "same-edition-changed",
          rule_refs: { status: "verified", references: [reference(HASH_A, YEAR)] } },
      ] }] }],
    }];
    const response = await client.post("/api/sheet/template/import", { cookie: chiefCookie, body: { year: YEAR, template } });
    assert.equal(response.status, 201);
    const stored = Object.fromEntries(created.db.prepare(
      "SELECT field_key, rule_refs FROM sheet_template WHERE year = ? AND level = 'item'",
    ).all(YEAR).map((row) => [row.field_key, JSON.parse(row.rule_refs)]));
    assert.equal(stored["brake-light"].status, "verified");
    assert.deepEqual(stored["brake-light"].references[0], {
      edition: YEAR, document: "formula-technical", rule_key: "formula-technical.brake-light",
      clause_id: "formula-technical-12-1", citation: "제12조 1항", source_hash: HASH_B,
      release_tag: `formula-technical-${YEAR}-v2`,
    }, "the renumbered clause is followed because its content hash is unchanged");
    // Changed content keeps the clause as a review candidate but never as verified.
    assert.equal(stored["brake-light-area"].status, "needs_review");
    assert.equal(stored["brake-light-area"].references[0].clause_id, "formula-technical-12-1");
    assert.equal(stored["brake-light-area"].references[0].source_hash, HASH_B);
    assert.equal(stored["same-edition-changed"].status, "needs_review");
    assert.equal(stored["same-edition-changed"].references[0].source_hash, HASH_B);
    assert.deepEqual(stored["operations-check"], { status: "needs_review", references: [] });
  });
});
