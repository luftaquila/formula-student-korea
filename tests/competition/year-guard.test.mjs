import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { currentCompetitionYear, assertCompetitionPreparationYear, assertCurrentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { createWriteYears } from "../../competition/lib/year-guard.mjs";
import { createCompetitionApp } from "../../competition/index.mjs";
import { createClient, makeAuthCookie, setupTestEnv, startServer, stopServer, TRUST_JWT } from "../helpers/test-utils.mjs";

setupTestEnv();
const YEAR = currentCompetitionYear();
const cookie = makeAuthCookie({ email: "guard@test.invalid", name: "Admin", role: "admin" });

describe("Competition mutation year guard", () => {
  let runtime, client, server, root;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "fsk-write-years-"));
    runtime = createCompetitionApp({
      dbPath: join(root, "competition.db"), uploadRoot: join(root, "uploads"),
      skipStaticValidation: true, enableNotificationScheduler: false, validateUser: TRUST_JWT,
    });
    const started = await startServer(runtime.app);
    server = started.server;
    client = createClient(started.baseUrl + "/competition/api/v1");
    for (const [id, year] of [[12, YEAR], [13, YEAR + 1], [14, YEAR - 1]]) {
      runtime.db.prepare("INSERT INTO sheet_template(id,year,level,name) VALUES (?,?,'category','Safety')").run(id, year);
    }
    for (const [id, year] of [[33, YEAR - 1], [34, YEAR + 1]]) {
      runtime.db.prepare("INSERT INTO session(id,year,name,start_at,end_at,late_end_at,created_by) VALUES (?,?,'Sample','2020','2030','','Test')").run(id, year);
    }
  });
  after(async () => {
    await stopServer(server);
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  function policy(module, method, path) {
    const route = runtime.modules[module].app.router.stack.find(layer =>
      layer.route?.path === "/api" + path && layer.route.methods[method])?.route;
    assert.ok(route, module + path);
    return (req = {}) => {
      const result = {};
      const response = {
        status(status) { result.status = status; return this; },
        json(data) { Object.assign(result, data); },
      };
      route.stack[0].handle({ path, method, ...req }, response, () => { result.accepted = true; });
      return result;
    };
  }

  it("uses the actual Queue year and guards the Score body year", () => {
    const priority = policy("queue", "post", "/admin/priority/:type");
    assert.equal(priority({ query: { year: YEAR - 1 }, body: { year: YEAR - 1 } }).accepted, true);
    const score = policy("score", "put", "/score/manual");
    assert.equal(score({ body: { year: YEAR } }).accepted, true);
    for (const year of [YEAR - 1, YEAR + 1]) {
      const result = score({ body: { year } });
      assert.deepEqual([result.status, result.code, result.year], [409, "YEAR_READ_ONLY", year]);
    }
  });

  it("checks body and query years as single values even for repeated inputs", () => {
    const score = policy("score", "put", "/score/manual");
    for (const year of [[], [YEAR], [YEAR, YEAR], [YEAR - 1], null]) {
      const result = score({ body: { year } });
      assert.deepEqual([result.status, result.code], [400, "INVALID_YEAR"]);
      assert.equal(result.year, undefined);
    }
    const { query } = createWriteYears({ check: assertCompetitionPreparationYear, logger: { warn() {} } });
    const result = {};
    query({ query: { year: [String(YEAR), String(YEAR)] } }, {
      status(status) { result.status = status; return this; },
      json(error) { result.code = error.code; },
    }, () => { result.accepted = true; });
    assert.deepEqual(result, { status: 400, code: "INVALID_YEAR" });
  });

  it("rejects structured year values with a validation error before a write", async () => {
    const res = await client.put("/score/score/manual", { cookie, body: {
      year: { toString: null }, team_num: 1, score_type: "report", value: 0,
    } });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "INVALID_YEAR");
  });

  it("does not apply read defaults or decimal notation to write targets", async () => {
    for (const year of ["", YEAR + ".0"]) {
      const res = await client.post("/teams?year=" + year, {
        cookie, body: { number: 7, name: "Team", university: "U" },
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, "INVALID_YEAR");
      assert.equal(policy("score", "put", "/score/manual")({ body: { year } }).status, 400);
      const copy = policy("inspection", "post", "/sheet/template/copy");
      assert.equal(copy({ body: { from_year: YEAR - 1, to_year: year } }).status, 400);
    }
  });

  it("guards stored template and session rows, including encoded paths and multiple reorder targets", async () => {
    for (const path of ["/sheet/template/:id", "/sheet/template/:id/rule-refs"]) {
      const template = policy("inspection", "put", path);
      for (const id of [12, 13]) assert.equal(template({ params: { id } }).accepted, true);
      assert.equal(template({ params: { id: 14 }, body: { year: YEAR } }).status, 409);
    }
    const reorder = policy("inspection", "post", "/sheet/template/reorder");
    assert.equal(reorder({ body: { items: [{ id: 12 }, { id: 14 }] } }).status, 409);
    for (const [method, path] of [["put", "/admin/sessions/:id"], ["post", "/sessions/:id/submit"]]) {
      const session = policy("documents", method, path);
      assert.equal(session({ params: { id: "34" } }).accepted, true);
      assert.equal(session({ params: { id: "33" } }).status, 409);
    }
    const res = await client.put("/inspection/SHEET/TEMPLATE/%31%34/", { cookie, body: { year: YEAR } });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).year, YEAR - 1);
  });

  it("checks current and next year on Documents body and path targets", () => {
    for (const [method, path] of [
      ["post", "/admin/sessions"], ["post", "/admin/student-teams"], ["put", "/admin/student-teams"],
      ["delete", "/admin/student-teams/:email/:year"], ["delete", "/admin/years/:year/files"],
    ]) {
      const guard = policy("documents", method, path);
      const check = year => guard(method !== "delete" ? { body: { year } } : { params: { year } });
      for (const year of [YEAR, YEAR + 1]) assert.equal(check(year).accepted, true);
      for (const year of [YEAR - 1, YEAR + 2]) assert.equal(check(year).code, "YEAR_READ_ONLY");
      for (const year of ["", "2020.5", "bad", 1999, 2100]) assert.equal(check(year).status, 400);
    }
  });

  it("permits historical sources while separately checking the copy or rule sync destination", () => {
    for (const path of ["/sheet/template/copy", "/sheet/template/rule-refs/sync"]) {
      const guard = policy("inspection", "post", path);
      for (const to_year of [YEAR, YEAR + 1]) {
        assert.equal(guard({ body: { from_year: YEAR - 1, to_year } }).accepted, true);
      }
      assert.equal(guard({ body: { from_year: YEAR - 1, to_year: YEAR + 2 } }).status, 409);
      assert.equal(guard({ body: { from_year: "bad", to_year: YEAR } }).status, 400);
    }
    const check = policy("inspection", "post", "/sheet/template/rule-refs/revalidate");
    assert.equal(check({ body: { year: YEAR } }).accepted, true);
    assert.equal(check({ body: { year: 1999 } }).status, 400);
  });

  it("checks the decoded Traffic record name and skips retired Registration routes", async () => {
    const remove = name => client.delete("/traffic/records/" + encodeURIComponent(name) + "/1", { cookie });
    assert.equal((await remove("legacy-record")).status, 400);
    assert.equal((await remove("FSK " + (YEAR - 1) + " 가속 1차")).status, 409);
    const guard = policy("traffic", "delete", "/records/:name/:rowid");
    assert.equal(guard({ params: { name: "FSK " + YEAR + " 가속 1차" } }).accepted, true);
    assert.equal((await client.post("/registration/lookup/", { cookie, body: { year: YEAR - 1 } })).status, 404);
  });

  it("switches the writable windows at the start of the KST year", t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T14:59:59.999Z") });
    const results = [];
    const logger = { warn() {} };
    const request = check => {
      const { body } = createWriteYears({ check, logger });
      body({ body: { year: 2026 } }, {
        status(n) { results.push(n); return this; }, json() {},
      }, () => results.push(200));
    };
    request(assertCurrentCompetitionYear);
    request(assertCompetitionPreparationYear);
    t.mock.timers.tick(1);
    request(assertCurrentCompetitionYear);
    request(assertCompetitionPreparationYear);
    assert.deepEqual(results, [200, 200, 409, 409]);
  });
});
