import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startScore, adminCookie } from './fixture.mjs';

let fixture, client, db;

beforeEach(async () => {
  fixture = await startScore();
  ({ client, db } = fixture);
});

afterEach(() => fixture?.close());

describe('PUT /api/score/endurance', () => {
  it('upserts a driver1_time field', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'driver1_time', value: 120000 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
  });

  it('persists trimmed driver names, clears blank names, and enforces the length limit', async () => {
    for (const [field, value] of [
      ['driver1_name', '  홍길동  '],
      ['driver2_name', '김드라이버'],
    ]) {
      const res = await client.put('/api/score/endurance', {
        body: { year: 2026, team_num: 1, field, value },
        cookie: adminCookie,
      });
      assert.equal(res.status, 200);
    }
    assert.deepEqual(
      db.prepare('SELECT driver1_name, driver2_name FROM score_endurance WHERE year = 2026 AND team_num = 1').get(),
      { driver1_name: '홍길동', driver2_name: '김드라이버' },
    );

    const cleared = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'driver2_name', value: '   ' },
      cookie: adminCookie,
    });
    assert.equal(cleared.status, 200);
    assert.equal(
      db.prepare('SELECT driver2_name FROM score_endurance WHERE year = 2026 AND team_num = 1').get().driver2_name,
      null,
    );

    const tooLong = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'driver1_name', value: '가'.repeat(101) },
      cookie: adminCookie,
    });
    assert.equal(tooLong.status, 400);
    assert.equal(
      db.prepare('SELECT driver1_name FROM score_endurance WHERE year = 2026 AND team_num = 1').get().driver1_name,
      '홍길동',
    );
  });

  it('accepts every supported status and allows clearing it', async () => {
    for (const status of ['DNF', 'DNS', 'DSQ', null]) {
      const res = await client.put('/api/score/endurance', {
        body: { year: 2026, team_num: 2, field: 'status', value: status },
        cookie: adminCookie,
      });
      assert.equal(res.status, 200);
      assert.equal(
        db.prepare('SELECT status FROM score_endurance WHERE year = 2026 AND team_num = 2').get().status,
        status
      );
    }
  });

  it('rejects invalid status', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'status', value: 'INVALID' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects negative numeric values', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'driver1_time', value: -1 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('accepts energy fields and permits negative net electric energy only', async () => {
    const net = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'electric_net_energy', value: -0.5 },
      cookie: adminCookie,
    });
    assert.equal(net.status, 200);

    const fuel = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'fuel_consumed', value: -0.5 },
      cookie: adminCookie,
    });
    assert.equal(fuel.status, 400);
  });

  it('rejects manual energy type and DSQ reason, and validates the DSQ flag', async () => {
    const badType = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'energy_type', value: 'E' },
      cookie: adminCookie,
    });
    assert.equal(badType.status, 400);

    const badDsq = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'energy_dsq', value: 2 },
      cookie: adminCookie,
    });
    assert.equal(badDsq.status, 400);

    const reason = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'energy_dsq_reason', value: '봉인 훼손' },
      cookie: adminCookie,
    });
    assert.equal(reason.status, 400);
  });

  it('persists and validates the endurance qualification flag with audit context', async () => {
    const qualified = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'qualified', value: 1 },
      cookie: adminCookie,
    });
    assert.equal(qualified.status, 200);
    assert.equal(
      db.prepare('SELECT qualified FROM score_endurance WHERE year = 2026 AND team_num = 1').get().qualified,
      1,
    );

    const invalid = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'qualified', value: 2 },
      cookie: adminCookie,
    });
    assert.equal(invalid.status, 400);

    for (const value of [null, '']) {
      const empty = await client.put('/api/score/endurance', {
        body: { year: 2026, team_num: 1, field: 'qualified', value },
        cookie: adminCookie,
      });
      assert.equal(empty.status, 400);
    }

    assert.equal(
      db.prepare('SELECT qualified FROM score_endurance WHERE year = 2026 AND team_num = 1').get().qualified,
      1,
    );

    const warnings = db.prepare(`
      SELECT detail FROM logs
      WHERE level = 'warn' AND action = 'endurance.update' AND target = '#1'
      ORDER BY id DESC LIMIT 3
    `).all().map(({ detail }) => JSON.parse(detail));
    assert.deepEqual(warnings.map(({ reason, field, requested }) => ({ reason, field, requested })), [
      { reason: 'invalid_toggle_value', field: 'qualified', requested: '' },
      { reason: 'invalid_toggle_value', field: 'qualified', requested: null },
      { reason: 'invalid_toggle_value', field: 'qualified', requested: 2 },
    ]);

    const audit = db.prepare(`
      SELECT detail FROM logs
      WHERE level = 'info' AND action = 'endurance.update' AND target = '#1'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.deepEqual(JSON.parse(audit.detail), {
      team: {
        id: 1,
        year: 2026,
        number: 1,
        university: '서울대',
        name: '팀A',
        active: true,
      },
      year: 2026,
      field: 'qualified',
      before: 0,
      after: 1,
    });
  });

  it('rejects non-allowed field', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 1, field: 'hackerfield', value: 999 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates year (too low)', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 1999, team_num: 1, field: 'driver1_time', value: 100 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates team_num (less than 1)', async () => {
    const res = await client.put('/api/score/endurance', {
      body: { year: 2026, team_num: 0, field: 'driver1_time', value: 100 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('Endurance calculation in aggregation', () => {
  it('DNS entry is represented explicitly without a result', async () => {
    // Set team 2 status to DNS
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'status', value: 'DNS' },
    });

    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const endurance = data.events.find(e => e.type === '내구');
    assert.ok(endurance, '내구 event should exist');
    assert.equal(endurance.records[2].result, null);
    assert.equal(endurance.records[2].status, 'DNS');
  });

  it('DNF entry has an explicit status and no result sentinel', async () => {
    // Set team 2 status to DNF
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'status', value: 'DNF' },
    });

    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const endurance = data.events.find(e => e.type === '내구');
    assert.ok(endurance, '내구 event should exist');
    assert.ok(endurance.records[2], 'DNF entry should be present');
    assert.equal(endurance.records[2].result, null);
    assert.equal(endurance.records[2].status, 'DNF');
  });

  it('DSQ entry has an explicit status and no result sentinel', async () => {
    // Set team 2 status to DSQ
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'status', value: 'DSQ' },
    });

    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const endurance = data.events.find(e => e.type === '내구');
    assert.ok(endurance, '내구 event should exist');
    assert.ok(endurance.records[2], 'DSQ entry should be present');
    assert.equal(endurance.records[2].result, null);
    assert.equal(endurance.records[2].status, 'DSQ');
  });

  it('calculates normal endurance time with all components', async () => {
    // Set up endurance penalty config
    await client.put('/api/score/penalty', {
      cookie: adminCookie,
      body: { year: 2026, event_type: '내구', cone_penalty: 2, oc_penalty: 10, start_delay: 5 },
    });

    // Clear status for team 1
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'status', value: null },
    });
    // Set all time fields for team 1
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver1_time', value: 60000 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver2_time', value: 65000 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver_change_time', value: 5000 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver1_start_delay', value: 2 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver2_start_delay', value: 1 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver1_cones', value: 3 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver2_cones', value: 2 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver1_oc', value: 1 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver2_oc', value: 0 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver1_penalty', value: 10 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 1, field: 'driver2_penalty', value: 5 },
    });

    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const endurance = data.events.find(e => e.type === '내구');
    assert.ok(endurance, '내구 event should exist');
    assert.ok(endurance.records[1], 'team 1 should have endurance record');

    // Expected calculation:
    // startDelayMs = (2 + 1) * 5 * 1000 = 15000
    // manualPenaltyMs = (10 + 5) * 1000 = 15000
    // result = 60000 + 65000 + 5000 + 15000 + 15000 = 160000
    assert.equal(endurance.records[1].result, 160000, 'endurance time should include all components');
    assert.equal(endurance.records[1].cones, 5, 'cones should be sum of both drivers');
    assert.equal(endurance.records[1].oc, 1, 'oc should be sum of both drivers');
  });

  it('skips endurance record when time fields are incomplete', async () => {
    // Clear team 2 status first so it's not DNS/DNF/DSQ
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'status', value: null },
    });
    // Set partial time fields (driver1_time and driver_change_time but NOT driver2_time)
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'driver1_time', value: 60000 },
    });
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'driver_change_time', value: 5000 },
    });
    // driver2_time is NOT set (null) — ensure it's null by clearing it
    await client.put('/api/score/endurance', {
      cookie: adminCookie,
      body: { year: 2026, team_num: 2, field: 'driver2_time', value: null },
    });

    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    const data = await res.json();
    const endurance = data.events.find(e => e.type === '내구');
    // Team 2 should be skipped because driver2_time is null
    assert.equal(endurance.records[2], undefined, 'incomplete endurance record should be skipped');
  });
});

describe('Energy score integration', () => {
  const year = 2088;

  beforeEach(() => {
    const insertSetting = db.prepare("INSERT OR REPLACE INTO score_setting (year, event_type, setting_key, value) VALUES (?, '에너지', ?, ?)");
    insertSetting.run(year, 'total', 35);
    insertSetting.run(year, 'distance_km', 20);
    insertSetting.run(year, 'fuel_factor', 2.31);
    db.prepare("INSERT OR REPLACE INTO score_setting (year, event_type, setting_key, value) VALUES (?, '보고서', 'total', ?)").run(year, 50);

    const insert = db.prepare(`
      INSERT OR REPLACE INTO score_endurance
        (year, team_num, driver1_time, driver_change_time, driver2_time, fuel_consumed, electric_net_energy)
      VALUES (?, ?, ?, NULL, ?, ?, ?)
    `);
    insert.run(year, 1, 50_000, 50_000, 1, null);
    insert.run(year, 2, 55_000, 55_000, null, 2);
  });

  it('returns energy scores with a blank driver-change overrun treated as zero', async () => {
    const res = await client.get(`/api/score?year=${year}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.energy.config.total, 35);
    assert.equal(data.energy.teams['1'].status, 'SCORED');
    assert.equal(data.energy.teams['1'].energyType, 'C');
    assert.equal(data.energy.teams['1'].score, 35);
    assert.equal(data.energy.teams['2'].energyType, 'E');
    assert.equal(data.energy.teams['2'].score, 0);
  });

  it('enforces the configured report maximum', async () => {
    const over = await client.put('/api/score/manual', {
      cookie: adminCookie,
      body: { year, team_num: 1, score_type: 'report', value: 51 },
    });
    assert.equal(over.status, 400);

    const exact = await client.put('/api/score/manual', {
      cookie: adminCookie,
      body: { year, team_num: 1, score_type: 'report', value: 50 },
    });
    assert.equal(exact.status, 200);
  });

  function seedFuel(incompleteYear) {
    db.prepare("INSERT OR REPLACE INTO score_setting (year, event_type, setting_key, value) VALUES (?, '에너지', 'distance_km', ?)").run(incompleteYear, 20);
    db.prepare("INSERT OR REPLACE INTO score_setting (year, event_type, setting_key, value) VALUES (?, '에너지', 'fuel_factor', ?)").run(incompleteYear, 2.31);
    db.prepare("INSERT OR REPLACE INTO score_endurance (year, team_num, fuel_consumed) VALUES (?, ?, ?)").run(incompleteYear, 1, 1);
  }

  it('returns corrected CO2/100km before endurance time and score settings are complete', async () => {
    const incompleteYear = 2087;
    seedFuel(incompleteYear);
    const res = await client.get(`/api/score?year=${incompleteYear}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.energy.teams['1'].status, 'PENDING');
    assert.equal(data.energy.teams['1'].correctedCo2, 2.31);
    assert.equal(data.energy.teams['1'].co2Per100Km, 11.55);
    assert.equal(data.energy.teams['1'].score, null);
  });

  it('calculates a numeric score after the energy total is entered in the score table', async () => {
    const scoringYear = 2087;
    seedFuel(scoringYear);
    for (const field of ['driver1_time', 'driver2_time']) {
      const timeUpdate = await client.put('/api/score/endurance', {
        cookie: adminCookie,
        body: { year: scoringYear, team_num: 1, field, value: 50_000 },
      });
      assert.equal(timeUpdate.status, 200);
    }

    const update = await client.put('/api/score/setting', {
      cookie: adminCookie,
      body: { year: scoringYear, event_type: '에너지', setting_key: 'total', value: 50 },
    });
    assert.equal(update.status, 200);

    const res = await client.get(`/api/score?year=${scoringYear}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.settings['에너지'].total, 50);
    assert.equal(data.energy.teams['1'].status, 'SCORED');
    assert.equal(data.energy.teams['1'].score, 50);
  });
});
