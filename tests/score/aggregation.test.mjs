import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startScore, adminCookie } from './fixture.mjs';

let fixture, client;

before(async () => {
  fixture = await startScore();
  ({ client } = fixture);
});

after(() => fixture?.close());

describe('GET /api/score/endurance (after writes)', () => {
  it('returns set endurance data', async () => {
    for (const [team_num, field, value] of [
      [1, 'driver1_time', 120000], [1, 'driver1_name', '  홍길동  '],
      [1, 'qualified', 1], [2, 'status', 'DNS'], [2, 'status', null],
    ]) {
      const write = await client.put('/api/score/endurance', {
        body: { year: 2026, team_num, field, value }, cookie: adminCookie,
      });
      assert.equal(write.status, 200, field);
    }
    const res = await client.get('/api/score/endurance?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    // Team 1 should have driver1_time = 120000
    assert.ok(data['1']);
    assert.equal(data['1'].driver1_time, 120000);
    // Team 2 should exist (status was set then cleared)
    assert.ok(data['2']);
    assert.equal(data['1'].fuel_extra, null);
    assert.equal(data['1'].qualified, 1);
    assert.equal(data['1'].driver1_name, '홍길동');
    assert.equal(data['1'].driver2_name, null);
    assert.equal('energy_dsq_reason' in data['1'], false);
  });
});

describe('GET /api/score', () => {
  it('rejects missing year', async () => {
    const res = await client.get('/api/score', { cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('aggregates entries, inspection, event records, manual scores, penalties, and settings', async () => {
    for (const [endpoint, fields] of [
      ['manual', { team_num: 1, score_type: 'report', value: 90 }],
      ['manual', { team_num: 2, score_type: 'report', value: 70 }],
      ['penalty', { event_type: '가속', cone_penalty: 2, oc_penalty: 10, start_delay: 5 }],
      ['setting', { event_type: '가속', setting_key: 'total_score', value: 75 }],
      ['endurance', { team_num: 1, field: 'driver1_time', value: 120000 }],
    ]) {
      const write = await client.put('/api/score/' + endpoint, {
        body: { year: 2026, ...fields }, cookie: adminCookie,
      });
      assert.equal(write.status, 200, endpoint);
    }
    const res = await client.get('/api/score?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.ok(data.entries);
    assert.ok(data.inspection);
    assert.ok(Array.isArray(data.events));
    assert.ok(data.manualScores);
    assert.ok(data.penalties);
    assert.ok(data.settings);
    assert.equal(data.entries['1'].univ, '서울대');
    assert.equal(data.entries['2'].univ, '카이스트');

    const accelEvent = data.events.find(e => e.type === '가속');
    assert.ok(accelEvent, 'should have 가속 event');
    assert.ok(accelEvent.records, 'should have records');
    assert.ok(accelEvent.records['1'], 'team 1 should have records');
    assert.ok(accelEvent.records['2'], 'team 2 should have records');

    assert.equal(data.manualScores['1'].report, 90);
    assert.equal(data.manualScores['2'].report, 70);

    assert.ok(data.penalties['가속']);
    assert.equal(data.penalties['가속'].cone_penalty, 2);
    assert.equal(data.penalties['가속'].oc_penalty, 10);
    assert.equal(data.penalties['가속'].start_delay, 5);

    assert.ok(data.settings['가속']);
    assert.equal(data.settings['가속'].total_score, 75);

    const enduranceEvent = data.events.find(e => e.type === '내구');
    assert.ok(enduranceEvent, 'should have 내구 event');
    assert.ok(enduranceEvent.records, 'should have endurance records');
  });

  it('penalty calculation: best run selected with penalty-adjusted time', async () => {
    const year = currentCompetitionYear();
    // First set penalty config for current year
    await client.put('/api/score/penalty', {
      body: { year, event_type: '가속', cone_penalty: 2, oc_penalty: 10, start_delay: 0 },
      cookie: adminCookie,
    });

    const res = await client.get(`/api/score?year=${year}`, { cookie: adminCookie });
    const data = await res.json();
    const accelEvent = data.events.find(e => e.type === '가속');

    // Team 1 has two runs:
    //   Run 1: result=50000, cones=0, oc=0 → adjusted = 50000
    //   Run 2: result=48000, cones=1, oc=0 → adjusted = 48000 + 1*2*1000 = 50000
    // Both have the same adjusted time; the reduce picks the first (run 1)
    // So best result should be 50000 with cones=0
    assert.equal(accelEvent.records['1'].result, 50000);
    assert.equal(accelEvent.records['1'].cones, 0);

    // Team 2 has one run:
    //   Run 3: result=52000, cones=0, oc=1 → adjusted = 52000 + 0 + 1*10*1000 = 62000
    // Only one valid run, so that's the best
    assert.equal(accelEvent.records['2'].result, 52000);
    assert.equal(accelEvent.records['2'].cones, 0);
    assert.equal(accelEvent.records['2'].oc, 1);
  });

});
