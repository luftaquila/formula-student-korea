import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startScore, createCompetitionQueries, adminCookie } from './fixture.mjs';

describe('Score aggregation business logic', () => {
  let fixture, cli;
  const cookie = adminCookie;
  const YEAR = currentCompetitionYear();

  before(async () => {
    fixture = await startScore(createCompetitionQueries({ rich: true }));
    cli = fixture.client;
  });

  after(() => fixture?.close());

  it('extracts corner weight data from inspection template', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.ok(data.inspection.cornerWeight, 'cornerWeight should be present');
    assert.equal(data.inspection.cornerWeight.categoryId, 100);
    assert.ok(data.inspection.cornerWeight.items.curb, 'curb item ID should be set');
    assert.ok(data.inspection.cornerWeight.teams[1], 'team 1 corner weight data should exist');
    assert.equal(data.inspection.cornerWeight.teams[1].curb, '250');
    assert.equal(data.inspection.cornerWeight.teams[1].fl, '63');
    assert.equal(data.inspection.cornerWeight.teams[1].rr, '61');
  });

  it('merges records from multiple tables for same event type', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    assert.ok(accel, '가속 event should exist');

    // Team 1 has runs from both 가속 1차 and 가속 2차
    assert.ok(accel.records[1], 'team 1 should have records');
    assert.ok(accel.records[1].allRuns.length >= 2, 'team 1 should have runs from multiple tables');
  });

  it('keeps the most recent DSQ when no normal finish exists', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    // Team 2: the newer DSQ wins over an older DNF, while a later DNS is ignored;
    // raw measured times and every status stay in allRuns.
    assert.ok(accel.records[2], 'team 2 should exist');
    assert.equal(accel.records[2].result, null);
    assert.equal(accel.records[2].status, 'DSQ');
    assert.deepEqual(accel.records[2].allRuns.map((run) => run.result), [48000, 49000, null]);
  });

  it('all-DNF runs produce an explicit DNF without a result sentinel', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    // Team 3: both runs are DNF.
    assert.ok(accel.records[3], 'team 3 should exist');
    assert.equal(accel.records[3].result, null);
    assert.equal(accel.records[3].status, 'DNF');
  });

  it('all-DNS runs produce DNS with no scoreable result', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    assert.ok(accel.records[4], 'team 4 should exist');
    assert.equal(accel.records[4].result, null);
    assert.equal(accel.records[4].status, 'DNS');
  });

  it('excludes disabled event modes from events', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const types = data.events.map(e => e.type);
    assert.ok(types.includes('가속'), '가속 (enabled) should be in events');
    assert.ok(!types.includes('스키드패드'), '스키드패드 (disabled) should NOT be in events');
    // 오토크로스 is enabled but has no records - should still appear with empty records
    assert.ok(types.includes('오토크로스'), '오토크로스 (enabled, no records) should be in events');
  });

  it('selects best run from merged multi-table records with penalty', async () => {
    // Set up penalty for 가속
    await cli.put('/api/score/penalty', {
      cookie,
      body: { year: YEAR, event_type: '가속', cone_penalty: 2, oc_penalty: 10, start_delay: 0 },
    });

    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    // Team 1: run1 = 50000 + 1*2*1000 = 52000, run2 = 55000 + 0 = 55000
    // Best = run1 (lower adjusted time)
    assert.equal(accel.records[1].result, 50000, 'best run from 가속 1차 should be selected');
    assert.equal(accel.records[1].cones, 1, 'best run cones should be from selected run');
  });
});

describe('Skidpad scoring time aggregation', () => {
  let fixture, cli;
  const cookie = adminCookie;
  const YEAR = currentCompetitionYear();

  before(async () => {
    const competitionQueries = createCompetitionQueries({
      records: (year) => [{
        name: `FSK ${year} 스키드패드`,
        records: [
          { rowid: 1, time: '2026-01-01T10:00:00Z', num: 1, univ: 'A', team: 'A', type: '스키드패드', result: 20_000, status: null, cones: 2, oc: 0, scoreboard: 1 },
          { rowid: 2, time: '2026-01-01T10:05:00Z', num: 1, univ: 'A', team: 'A', type: '스키드패드', result: 21_000, status: null, cones: 0, oc: 0, scoreboard: 1 },
          { rowid: 3, time: '2026-01-01T10:10:00Z', num: 2, univ: 'B', team: 'B', type: '스키드패드', result: 18_000, status: null, cones: 0, oc: 0, scoreboard: 1 },
        ],
      }],
      modes: [{ event_type: '스키드패드', enabled: 1 }],
    });
    fixture = await startScore(competitionQueries);
    cli = fixture.client;

    const penalty = await cli.put('/api/score/penalty', {
      cookie,
      body: { year: YEAR, event_type: '스키드패드', cone_penalty: 0.3, oc_penalty: 0, start_delay: 0 },
    });
    assert.equal(penalty.status, 200);
  });

  after(() => fixture?.close());

  it('selects the best run from the lap average plus all cone penalties', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const skidpad = data.events.find((event) => event.type === '스키드패드');

    // Run 1: 20,000 / 2 + 2 * 300 = 10,600 ms
    // Run 2: 21,000 / 2 = 10,500 ms, so run 2 is the regulatory best.
    assert.equal(skidpad.records[1].result, 21_000);
    assert.equal(skidpad.records[1].cones, 0);
  });

  it('publishes the skidpad lap average instead of the measured lap sum', async () => {
    const enabled = await cli.put('/api/score/publication', {
      cookie,
      body: { year: YEAR, enabled: true },
    });
    assert.equal(enabled.status, 200);

    const res = await cli.get(`/api/score/public/${YEAR}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    const skidpad = data.events.find((event) => event.type === '스키드패드');

    assert.deepEqual(skidpad.records['1'], { result: 10_500, status: null });
    assert.deepEqual(skidpad.records['2'], { result: 9_000, status: null });
  });
});

describe('Score aggregation over the pre-filtered traffic year response', () => {
  let fixture, cli;
  const cookie = adminCookie;
  const YEAR = currentCompetitionYear();

  before(async () => {
    const competitionQueries = createCompetitionQueries({
      records: (year) => [{
        name: `FSK ${year} 가속 1차`,
        records: [{ rowid: 1, time: 'T1', num: 1, univ: 'A', team: 'A', type: '가속', result: 50000, status: null, cones: 0, oc: 0, scoreboard: 1 }],
      }],
      modes: [{ event_type: '가속', enabled: 1 }],
    });
    fixture = await startScore(competitionQueries);
    cli = fixture.client;
  });

  after(() => fixture?.close());

  it('aggregates only the tables present in the traffic year response', async () => {
    const res = await cli.get(`/api/score?year=${YEAR}`, { cookie });
    assert.equal(res.status, 200);
    const data = await res.json();

    const accel = data.events.find(e => e.type === '가속');
    assert.ok(accel, '가속 event should exist');
    // traffic이 가속 1차(50000)만 돌려주므로 그 하나만 집계되어야 한다
    // (실제 숨김 필터링 검증은 tests/traffic/traffic.test.mjs).
    assert.equal(accel.records[1].result, 50000, 'should aggregate the single returned run');
    assert.equal(accel.records[1].allRuns.length, 1, 'no extra runs should appear');
  });
});
