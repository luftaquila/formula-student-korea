import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("../../competition/node_modules/better-sqlite3");

import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { installCanonicalTeamReferences, assertCanonicalTeamReferences } from "../../competition/lib/team-references.mjs";
import { ensureCompetitionTeamSchema, TeamStore } from "../../competition/lib/team-store.mjs";

const YEAR = currentCompetitionYear();

describe("Competition TeamStore", () => {
  it("allows independent partial saves across renumbering but rejects a stale overwrite of one field", (t) => {
    const db = new Database(":memory:");
    t.after(() => db.close());
    const store = new TeamStore(db);
    const team = store.createTeam(YEAR, { number: 7, university: "A", name: "Original" });
    store.updateTeam(team.id, { number: 17, expected: { number: 7 } });
    store.updateTeam(team.id, { name: "Changed", expected: { name: "Original" } });
    store.updateTeam(team.id, { university: "B", expected: { university: "A" } });
    assert.throws(() => store.updateTeam(team.id, { name: "Stale", expected: { name: "Original" } }),
      error => error.status === 409 && error.code === "TEAM_STALE_WRITE");
    const saved = store.getById(team.id);
    assert.deepEqual([saved.number, saved.university, saved.name], [17, "B", "Changed"]);
  });

  it("stores stable IDs without snapshot, finalize, version, or soft-delete state", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    const type = store.createVehicleType(YEAR, { name: "C-Formula", color: "red" });
    const team = store.createTeam(YEAR, {
      number: 7, university: "A University", name: "Alpha", vehicleTypeId: type.id,
    });
    const updated = store.updateTeam(team.id, { number: 17, name: "Alpha 2" }).after;
    assert.equal(updated.id, team.id);
    assert.equal(updated.number, 17);
    assert.equal(store.getByNumber(YEAR, 7), null);
    assert.deepEqual(
      db.prepare("PRAGMA table_info(competition_team)").all().map(({ name }) => name),
      ["id", "year", "num", "univ", "name", "vehicle_type_id", "active", "created_at", "updated_at"],
    );
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'competition_year_version'").get(), undefined);
    for (const method of ["snapshot", "applySnapshot", "roster", "setFinalized", "version"]) {
      assert.equal(typeof store[method], "undefined");
    }
    db.close();
  });

  it("allows current and next-year roster preparation but rejects other-year mutations", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    db.prepare(`INSERT INTO competition_team (year, num, univ, name) VALUES (?, 1, 'Old', 'Old')`).run(YEAR - 1);
    assert.equal(store.listTeams(YEAR - 1, { includeInactive: true })[0].name, "Old");
    assert.throws(
      () => store.updateTeam(1, { name: "Changed" }),
      (error) => error.status === 409 && error.code === "YEAR_READ_ONLY",
    );

    const futureType = store.createVehicleType(YEAR + 1, { name: "Future EV", color: "blue" });
    const futureTeam = store.createTeam(YEAR + 1, {
      number: 2, university: "B", name: "Future", vehicleTypeId: futureType.id,
    });
    assert.equal(store.updateTeam(futureTeam.id, { name: "Prepared" }).after.name, "Prepared");
    assert.equal(
      store.updateVehicleType(futureType.id, { name: "Future EV 2" }).after.name,
      "Future EV 2",
    );
    const unusedFutureType = store.createVehicleType(YEAR + 1, { name: "Unused", color: "red" });
    assert.equal(store.deleteVehicleType(unusedFutureType.id).year, YEAR + 1);

    assert.throws(
      () => store.createTeam(YEAR + 2, { number: 3, university: "C", name: "Too Future" }),
      (error) => error.status === 409 && error.code === "YEAR_READ_ONLY",
    );
    db.close();
  });

  it("imports a complete team list exactly once into an empty preparation year", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    const preparationYear = YEAR + 1;
    const type = store.createVehicleType(preparationYear, { name: "E-Formula", color: "blue" });
    const imported = store.importInitial(preparationYear, { teams: [
      { number: 1, university: "A", name: "Alpha", vehicleTypeId: type.id },
      { number: 2, university: "B", name: "Beta", active: false },
    ] });
    assert.equal(imported.length, 2);
    assert.equal(imported[1].active, false);
    assert.throws(
      () => store.importInitial(preparationYear, { teams: [] }),
      (error) => error.status === 409 && error.code === "TEAM_IMPORT_NOT_EMPTY",
    );
    assert.equal(store.listTeams(preparationYear, { includeInactive: true }).length, 2);
    db.close();
  });

  it("keeps a rejected import atomic", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    assert.throws(() => store.importInitial(YEAR, { teams: [
      { number: 3, university: "A", name: "A" },
      { number: 3, university: "B", name: "B" },
    ] }), /중복/);
    assert.deepEqual(store.listTeams(YEAR, { includeInactive: true }), []);
    db.close();
  });

  it("updates number projections by team_id and clears only transient state on deactivate", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    const team = store.createTeam(YEAR, { number: 5, university: "A", name: "Alpha" });
    db.exec(`
      CREATE TABLE inspection_history (id INTEGER PRIMARY KEY, year INTEGER, num INTEGER, team_id INTEGER);
      CREATE TABLE inspection_queue (id INTEGER PRIMARY KEY, year INTEGER, num INTEGER, team_id INTEGER);
    `);
    db.prepare("INSERT INTO inspection_history VALUES (1, ?, 5, ?)").run(YEAR, team.id);
    db.prepare("INSERT INTO inspection_queue VALUES (1, ?, 5, ?)").run(YEAR, team.id);
    const result = store.updateTeam(team.id, { number: 9, active: false });
    assert.equal(db.prepare("SELECT num FROM inspection_history").get().num, 9);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inspection_queue").get().count, 0);
    assert.deepEqual(result.clearedTransientState, { inspection_queue: 1 });
    assert.equal(store.getById(team.id).active, false);
    db.close();
  });

  it("preserves the Traffic event type while updating team display projections", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    const type = store.createVehicleType(YEAR, { name: "EV", color: "blue" });
    const team = store.createTeam(YEAR, {
      number: 15, university: "Before University", name: "Before Team", vehicleTypeId: type.id,
    });
    db.exec(`
      CREATE TABLE record (
        name TEXT, num INTEGER, univ TEXT, team TEXT, type TEXT, team_id INTEGER
      );
    `);
    db.prepare("INSERT INTO record VALUES (?, 15, 'Before University', 'Before Team', '가속', ?)")
      .run(`FSK ${YEAR} 가속 1차`, team.id);

    store.updateTeam(team.id, { number: 25, university: "After University", name: "After Team" });

    assert.deepEqual(db.prepare("SELECT num, univ, team, type FROM record").get(), {
      num: 25,
      univ: "After University",
      team: "After Team",
      type: "가속",
    });
    db.close();
  });

  it("fails closed on the abandoned preview schema instead of maintaining it", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE competition_year_version (year INTEGER PRIMARY KEY, version INTEGER)");
    assert.throws(() => ensureCompetitionTeamSchema(db), /unsupported preview Competition schema/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'competition_team'").get(), undefined);
    db.close();
  });
});

describe("team binding and projection boundaries", () => {
  // Independent inventory of all number copies. Legacy queue logs may be unbound.
  const numbered = {
    current_inspection: "num", inspection_queue: "num", inspection_history: "num",
    team_priority: "num", cancel_penalty: "num", booth_log: "num", queue_log: "num",
    sheet_answer: "team_num", sheet_category_result: "team_num", sheet_inspector: "team_num",
    score_manual: "team_num", score_endurance: "team_num", student_team: "team_num",
    session_team: "team_num", submission: "team_num",
  };

  it("binds and validates all number copies, including session-derived years and historical log exceptions", () => {
    const db = new Database(":memory:");
    const store = new TeamStore(db);
    const team = store.createTeam(YEAR, { number: 1, name: "Original", university: "U" });
    db.exec("CREATE TABLE session(id INTEGER PRIMARY KEY, year INTEGER)");
    db.prepare("INSERT INTO session VALUES(1,?)").run(YEAR);
    for (const [name, column] of Object.entries(numbered)) {
      const bySession = name === "session_team" || name === "submission";
      db.exec("CREATE TABLE " + name + " (" + column + " INTEGER, " + (bySession ? "session_id" : "year") + " INTEGER)");
      db.prepare("INSERT INTO " + name + " VALUES(1,?)").run(bySession ? 1 : YEAR);
    }
    installCanonicalTeamReferences(db);
    assertCanonicalTeamReferences(db);
    const result = store.updateTeam(team.id, { number: 27 });
    assert.deepEqual(Object.keys(result.projections).sort(), Object.keys(numbered).sort());
    const replacement = store.createTeam(YEAR, { number: 1, name: "Replacement", university: "U" });
    for (const [name, column] of Object.entries(numbered)) {
      assert.deepEqual(db.prepare("SELECT " + column + " AS num, team_id FROM " + name).get(), { num: 27, team_id: team.id });
      db.prepare("UPDATE " + name + " SET team_id = ?").run(replacement.id);
      if (name === "booth_log" || name === "queue_log") assertCanonicalTeamReferences(db);
      else assert.throws(() => assertCanonicalTeamReferences(db), new RegExp(name + "=1"));
      db.prepare("UPDATE " + name + " SET team_id = ?").run(team.id);
    }
    assertCanonicalTeamReferences(db);
    db.close();
  });

  function measureTypeEdits(count) {
    let queries = 0;
    const db = new Database(":memory:", { verbose: () => queries++ });
    const store = new TeamStore(db);
    const type = store.createVehicleType(YEAR, { name: "Old", color: "red" });
    db.exec(`
      CREATE TABLE inspection_history (num INTEGER, year INTEGER);
      CREATE TABLE record (name TEXT, num INTEGER, univ TEXT, team TEXT, status TEXT);
      CREATE TABLE wireless_session (event_type TEXT, team_json TEXT, updated_at TEXT);
    `);
    for (let i = 1; i <= count; i++) {
      const team = store.createTeam(YEAR, { number: i, university: "U", name: "T", vehicleTypeId: type.id });
      db.prepare("INSERT INTO inspection_history VALUES(?,?)").run(i, YEAR);
      db.prepare("INSERT INTO record VALUES(?,?,'U','T','')").run("FSK " + YEAR, i);
      if (i === 1) db.prepare("INSERT INTO wireless_session VALUES('accel',?,NULL)")
        .run(JSON.stringify({ num: i, teamId: team.id, type: type.name, extra: 42 }));
    }
    installCanonicalTeamReferences(db);
    const costs = [];
    for (const patch of [{ color: "blue" }, { sortOrder: 7 }, { name: "New" }]) {
      queries = 0;
      const { projections } = store.updateVehicleType(type.id, patch);
      assert.deepEqual(projections, patch.name ? { wireless_session: 1 } : {});
      costs.push(queries);
    }
    if (count === 1) {
      const snapshot = JSON.parse(db.prepare("SELECT team_json FROM wireless_session").get().team_json);
      assert.equal(snapshot.type, "New");
      assert.equal(snapshot.extra, 42);
      const renamed = store.updateTeam(snapshot.teamId, { name: "Changed" });
      assert.deepEqual(renamed.projections, { record: 1, wireless_session: 1 });
      db.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON wireless_session BEGIN SELECT RAISE(ABORT,'forced'); END;");
      assert.throws(() => store.updateVehicleType(type.id, { name: "Rollback" }), /forced/);
      assert.equal(store.getVehicleType(type.id).name, "New");
    }
    db.close();
    return costs;
  }

  it("updates actual type copies without adding queries per team", () => {
    const single = measureTypeEdits(1);
    const many = measureTypeEdits(100);
    assert.ok(many.every((cost, i) => cost <= single[i]), JSON.stringify({ single, many }));
  });
});
