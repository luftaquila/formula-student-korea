import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { currentCompetitionYear, assertCompetitionPreparationYear, assertCurrentCompetitionYear } from "../../shared/common/competition-year.mjs";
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

  async function expectYearError(request, year) {
    const response = await request;
    assert.equal(response.status, year === undefined ? 400 : 409, response.url);
    const error = await response.json();
    assert.equal(error.code, year === undefined ? "INVALID_YEAR" : "YEAR_READ_ONLY");
    if (year !== undefined) assert.equal(error.year, year);
  }

  it("uses the current year for Queue and the submitted year for Score", async () => {
    runtime.teams.createTeam(YEAR, { number: 1, name: "Team", university: "U" });
    const priority = await client.post("/queue/admin/priority/battery?year=" + (YEAR - 1), {
      cookie, body: { num: 1, priority: 1, year: YEAR - 1 },
    });
    assert.equal(priority.status, 201);
    assert.equal(runtime.db.prepare("SELECT year FROM team_priority WHERE num = 1").get().year, YEAR);

    const score = year => client.put("/score/score/manual", {
      cookie, body: { year, team_num: 1, score_type: "bonus", value: 3 },
    });
    assert.equal((await score(YEAR)).status, 200);
    for (const year of [YEAR - 1, YEAR + 1]) await expectYearError(score(year), year);
    for (const year of [[YEAR], [YEAR, YEAR], null, { toString: null }, "", YEAR + ".0"]) {
      await expectYearError(score(year));
    }
  });

  it("rejects empty, repeated and decimal year parameters on writes", async () => {
    for (const year of ["", YEAR + ".0", YEAR + "&year=" + YEAR]) {
      await expectYearError(client.post("/teams?year=" + year, {
        cookie, body: { number: 7, name: "Team", university: "U" },
      }));
    }
  });

  it("guards stored template years, including encoded paths and mixed reorder targets", async () => {
    const edit = { cookie, body: { year: YEAR, name: "Edited" } };
    assert.equal((await client.put("/inspection/sheet/template/13", edit)).status, 200);
    await expectYearError(client.put("/inspection/SHEET/TEMPLATE/%31%34/", edit), YEAR - 1);
    await expectYearError(client.put("/inspection/sheet/template/14/rule-refs", edit), YEAR - 1);
    await expectYearError(client.post("/inspection/sheet/template/reorder", {
      cookie, body: { items: [{ id: 12 }, { id: 14 }] },
    }), YEAR - 1);
  });

  it("uses each Documents session, body or path year to reject out-of-window changes", async () => {
    const student = makeAuthCookie({ email: "student@test.invalid", name: "Student", role: "student" });
    const edit = { cookie, body: { year: YEAR } };
    await expectYearError(client.put("/documents/admin/sessions/33", edit), YEAR - 1);
    await expectYearError(client.post("/documents/sessions/33/submit", { cookie: student }), YEAR - 1);
    await expectYearError(client.put("/documents/admin/student-teams", {
      cookie, body: { year: YEAR + 2 },
    }), YEAR + 2);
    await expectYearError(client.delete("/documents/admin/student-teams/student@test.invalid/" + (YEAR - 1), { cookie }), YEAR - 1);
    await expectYearError(client.delete("/documents/admin/years/" + (YEAR + 2) + "/files", { cookie }), YEAR + 2);
    await expectYearError(client.delete("/documents/admin/years/bad/files", { cookie }));
    assert.equal((await client.delete("/documents/admin/sessions/34", { cookie })).status, 200);
  });

  it("validates historical sources separately from the copy and rule sync targets", async () => {
    for (const path of ["copy", "rule-refs/sync"]) {
      const copy = (from_year, to_year) => client.post("/inspection/sheet/template/" + path, {
        cookie, body: { from_year, to_year },
      });
      await expectYearError(copy(YEAR - 1, YEAR + 2), YEAR + 2);
      await expectYearError(copy("bad", YEAR));
      await expectYearError(copy(YEAR - 1, YEAR + ".0"));
    }
    await expectYearError(client.post("/inspection/sheet/template/rule-refs/revalidate", {
      cookie, body: { year: 1999 },
    }));
  });

  it("checks decoded Traffic record names and skips retired Registration routes", async () => {
    const remove = name => client.delete("/traffic/records/" + encodeURIComponent(name) + "/1", { cookie });
    const invalid = await remove("legacy-record");
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "INVALID_RECORD_YEAR");
    await expectYearError(remove("FSK " + (YEAR - 1) + " 가속 1차"), YEAR - 1);
    assert.equal((await remove("FSK " + YEAR + " 가속 1차")).status, 404);
    assert.equal((await client.post("/registration/lookup/", { cookie, body: { year: YEAR - 1 } })).status, 404);
  });

  it("switches the writable windows at the start of the KST year", () => {
    const midnight = Date.parse("2026-12-31T15:00:00Z");
    for (const check of [assertCurrentCompetitionYear, assertCompetitionPreparationYear]) {
      assert.equal(check(2026, { now: new Date(midnight - 1) }), 2026);
      assert.throws(() => check(2026, { now: new Date(midnight) }), { code: "YEAR_READ_ONLY" });
    }
  });
});
