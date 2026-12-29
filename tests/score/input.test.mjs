import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startScore, createCompetitionQueries, adminCookie, richTemplate } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

const mainCompetitionQueries = createCompetitionQueries();

let fixture, client, db;

before(async () => {
  fixture = await startScore(mainCompetitionQueries);
  ({ client, db } = fixture);
});

after(() => fixture?.close());

describe('Score mutation preflight auditing', () => {
  it('audits inactive teams and canonical/report-limit lookup failures', async (t) => {
    const { db: rawDb, client: isolated, close } = await startScore();
    t.after(close);
    rawDb.exec(`
      CREATE TABLE competition_team (
        id INTEGER PRIMARY KEY,
        year INTEGER NOT NULL,
        num INTEGER NOT NULL,
        active INTEGER NOT NULL
      );
      INSERT INTO competition_team (id, year, num, active) VALUES
        (991, ${CURRENT_YEAR}, 991, 0),
        (992, ${CURRENT_YEAR}, 992, 1);
    `);
    const inactiveManual = await isolated.put('/api/score/manual', {
      body: { year: CURRENT_YEAR, team_num: 991, score_type: 'bonus', value: 3 },
      cookie: adminCookie,
    });
    const inactiveEndurance = await isolated.put('/api/score/endurance', {
      body: { year: CURRENT_YEAR, team_num: 991, field: 'driver1_time', value: 1000 },
      cookie: adminCookie,
    });
    assert.deepEqual([inactiveManual.status, inactiveEndurance.status], [409, 409]);

    rawDb.exec('ALTER TABLE competition_team RENAME COLUMN active TO unavailable');
    const failedTeamLookup = await isolated.put('/api/score/manual', {
      body: { year: CURRENT_YEAR, team_num: 992, score_type: 'bonus', value: 4 },
      cookie: adminCookie,
    });
    assert.equal(failedTeamLookup.status, 500);
    assert.doesNotMatch(await failedTeamLookup.text(), /SQLITE|no such column/);
    rawDb.exec('ALTER TABLE competition_team RENAME COLUMN unavailable TO active');

    rawDb.exec('DROP TABLE score_setting');
    const failedReportLimit = await isolated.put('/api/score/manual', {
      body: { year: CURRENT_YEAR, team_num: 992, score_type: 'report', value: 5 },
      cookie: adminCookie,
    });
    assert.equal(failedReportLimit.status, 500);
    assert.doesNotMatch(await failedReportLimit.text(), /SQLITE|score_setting/);

    const logs = rawDb.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND action IN ('manual_score.update', 'endurance.update')
      ORDER BY id
    `).all();
    assert.deepEqual(logs.map((row) => row.action), [
      'manual_score.update', 'endurance.update', 'manual_score.update', 'manual_score.update',
    ]);
    const details = logs.map((row) => JSON.parse(row.detail));
    assert.equal(details[0].error, 'inactive_or_missing_team');
    assert.equal(details[1].error, 'inactive_or_missing_team');
    assert.match(details[2].error, /active/);
    assert.equal(details[2].phase, 'canonical_team_lookup');
    assert.match(details[3].error, /score_setting/);
    assert.equal(details[3].phase, 'report_limit_lookup');
  });
});

describe("Score input boundaries", () => {
  const year = 2074;
  const cookie = adminCookie;
  const getScore = () => client.get(`/api/score?year=${year}`, { cookie });
  const getPublic = () => client.get(`/api/score/public/${year}`);
  async function publish(enabled) {
    const res = await client.put("/api/score/publication", { body: { year, enabled }, cookie });
    assert.equal(res.status, 200);
  }

  it("does not disclose disabled modes on empty, failed or malformed reads and retries without caching errors", async (t) => {
    let modes = [{ event_type: "가속", enabled: 0 }];
    t.mock.method(mainCompetitionQueries.traffic, "eventModes", () => {
      if (modes instanceof Error) throw modes;
      return modes;
    });
    t.after(() => publish(false));
    for (modes of [[{ event_type: "가속", enabled: 0 }], []]) {
      await publish(true);
      assert.deepEqual((await (await getScore()).json()).events.map(e => e.type), ["내구"]);
      assert.deepEqual((await (await getPublic()).json()).events, []);
    }
    await publish(true);
    for (modes of [new Error("modes offline"), null, [{ event_type: "가속", enabled: "0" }]]) {
      assert.equal((await getScore()).status, 500);
      assert.equal((await getPublic()).status, 500);
    }
    modes = [{ event_type: "가속", enabled: 1 }];
    assert.equal((await (await getPublic()).json()).events[0].records[1].result, 48000);
    const detail = db.prepare("SELECT detail FROM logs WHERE action = 'score.fetch_event_modes' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(detail.detail).year, year);
  });

  it("retains raw timings but only publishes positive finishes", async (t) => {
    t.mock.method(mainCompetitionQueries.traffic, "yearRecordGroups", () => [{ records: [
      { num: 1, type: "가속", result: null, status: "DNS" },
      { num: 1, type: "가속", result: 12000 },
      { num: 1, type: "가속", result: 0 },
      { num: 2, type: "가속", result: 0 },
      { num: 3, type: "가속", result: 0 },
    ] }]);
    await publish(true);
    t.after(() => publish(false));
    const admin = (await (await getScore()).json()).events[0].records;
    assert.equal(admin[1].result, 12000);
    assert.deepEqual(admin[1].allRuns.map(run => run.result), [null, 12000, 0]);
    assert.deepEqual((await (await getPublic()).json()).events[0].records, {
      1: { result: 12000, status: null }, 2: { result: null, status: "DNS" },
    });
  });

  it("requires a unique numeric mapping and honors the reviewed template keys after copying and renaming", async (t) => {
    const tree = structuredClone(richTemplate);
    t.mock.method(mainCompetitionQueries.inspection, "templateTree", () => tree);
    const items = tree[0].subcategories[0].groups[0].items;
    const read = async () => (await (await getScore()).json()).inspection.cornerWeight;
    items.push({ ...items[0], id: 301 });
    assert.equal(await read(), null);
    items.pop();
    items[0].answer_type = "text";
    assert.equal(await read(), null);
    items[0].answer_type = "number";
    tree.push(structuredClone(tree[0]));
    assert.equal(await read(), null);
    tree.pop();
    tree[0].name = "차량 중량";
    items.forEach((item, i) => {
      item.name += " (kg)";
      item.field_key = "item-2026-" + [890, 897, 898, 899, 900][i];
    });
    assert.deepEqual((await read()).items, { curb: 201, fl: 202, fr: 203, rl: 204, rr: 205 });
    items[1].field_key = items[0].field_key;
    assert.equal(await read(), null);
  });

  it("rejects untyped values and read-only or inherited endurance keys without inserting a row", async () => {
    for (const [field, value] of [
      ["year", year], ["team_id", 4], ["team_num", 2], ["constructor", 3], ["__proto__", 1],
      ["driver1_name", {}], ["driver2_time", true], ["qualified", [1]], ["driver1_oc", 1.5],
      ["driver_change_time", 0.5], ["fuel_consumed", " "], ["driver1_cones", []], ["energy_dsq", null],
    ]) {
      const res = await client.put("/api/score/endurance", { cookie, body: { year, team_num: 1, field, value } });
      assert.equal(res.status, 400, field);
    }
    assert.equal(db.prepare("SELECT COUNT(*) n FROM score_endurance WHERE year=?").get(year).n, 0);
  });

  it("stores boolean endurance flags as integers", async () => {
    const flagYear = year + 1;
    for (const field of ["qualified", "energy_dsq"]) {
      for (const value of [true, false]) {
        const res = await client.put("/api/score/endurance", { cookie, body: { year: flagYear, team_num: 1, field, value } });
        assert.equal(res.status, 200);
        const row = db.prepare("SELECT qualified, energy_dsq FROM score_endurance WHERE year=? AND team_num=1").get(flagYear);
        assert.equal(row[field], Number(value));
      }
    }
  });
});

it("writes each editable endurance field only to the selected team and year", async () => {
  const { enduranceUpdate } = await import("../../competition/modules/score/server/store.mjs");
  db.exec("INSERT INTO score_endurance (year, team_num) VALUES (2076, 1), (2076, 2), (2077, 1)");
  const selected = db.prepare("SELECT * FROM score_endurance WHERE year = 2076 AND team_num = 1");
  for (const { name, type } of db.pragma("table_info('score_endurance')")) {
    if (["year", "team_num", "team_id"].includes(name)) continue;
    const value = name === "status" ? "DSQ" : type === "TEXT" ? "Driver" : 1;
    const update = enduranceUpdate(name, value);
    assert.equal(db.prepare(update.sql).run(update.value, 2076, 1).changes, 1, name);
    assert.equal(selected.get()[name], value, name);
  }
});
