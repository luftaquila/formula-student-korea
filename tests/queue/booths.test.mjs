import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import {
  currentCompetitionYear,
  competitionYearBounds,
} from '../../shared/common/competition-year.mjs';
import { startQueue, boothOccupancy, registerTeam, officialCookie, chiefCookie } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

const fixture = useTestApp(startQueue, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

async function expandBooths() {
  const res = await client.patch('/api/admin/booths/battery/config', {
    body: { count: 3 },
    cookie: chiefCookie,
  });
  assert.equal(res.status, 200);
}

async function enterBooth(num = 1, booth = 1) {
  await registerTeam(client, num, 'battery');
  const res = await client.post(`/api/admin/booths/battery/${booth}/enter`, {
    body: { num }, cookie: officialCookie,
  });
  assert.equal(res.status, 200);
}

async function exitBooth() {
  await enterBooth();
  db.prepare("UPDATE booth SET timer_paused_ms = 7000 WHERE inspection = 'battery' AND booth_num = 1").run();
  const res = await client.post('/api/admin/booths/battery/1/exit', {
    cookie: officialCookie, body: boothOccupancy(db, 'battery'),
  });
  assert.equal(res.status, 200);
}

describe('Booth management', () => {
  it('GET /api/admin/booths/:type returns booth list', async () => {
    const res = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 1);
  });

  it('PATCH /api/admin/booths/:type/config increases booth count', async () => {
    await expandBooths();
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    assert.equal(data.length, 3);
  });

  it('keeps a team queued when the booth is inactive and admits it after reactivation', async () => {
    const url = '/api/admin/booths/battery/1';
    const setActive = active => client.patch(url, { body: { active }, cookie: officialCookie });
    const enter = () => client.post(url + '/enter', { body: { num: 1 }, cookie: officialCookie });
    await registerTeam(client, 1, 'battery');
    assert.equal((await setActive(false)).status, 200);
    assert.equal((await enter()).status, 400);
    assert.equal((await setActive(true)).status, 200);
    assert.equal((await enter()).status, 200);
  });

  it('POST /api/admin/booths/:type/:boothNum/enter moves entry from queue to booth', async () => {
    await enterBooth();
    // Verify booth is occupied
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    const booth1 = data.find(b => b.booth_num === 1);
    assert.equal(booth1.occupied_by, 1);
    // Verify queue is empty
    const queue = await client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    const qData = await queue.json();
    assert.ok(!qData.some(d => d.num === 1));
  });

  it('POST /api/admin/booths/:type/:boothNum/enter rejects if entry not in queue', async () => {
    await expandBooths();
    const res = await client.post('/api/admin/booths/battery/2/enter', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /대기열에 존재하지 않는/);
  });

  it('POST /api/admin/booths/:type/:boothNum/enter rejects if booth occupied', async () => {
    await enterBooth();
    await registerTeam(client, 2, 'battery');
    // Try to enter booth 1 which is occupied by entry 1
    const res = await client.post('/api/admin/booths/battery/1/enter', {
      body: { num: 2 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /이미 사용 중인 부스/);
  });

  it('refuses stale exit and timer requests after a booth changes occupants', async () => {
    const path = '/api/admin/booths/battery/1';
    const exit = body => client.post(path + '/exit', { cookie: officialCookie, body });
    const pause = body => client.patch(path + '/timer', { cookie: officialCookie, body: { ...body, paused: true } });
    await enterBooth(1);
    const first = boothOccupancy(db, 'battery');
    assert.equal((await exit(first)).status, 200);
    await enterBooth(2);
    const current = boothOccupancy(db, 'battery');
    for (const stale of [first, { ...current, entered_at: current.entered_at - 1 }, { ...current, occupied_by: 1 }]) {
      assert.equal((await pause(stale)).status, 409);
      assert.equal((await exit(stale)).status, 409);
    }
    assert.equal((await pause({})).status, 400);
    assert.equal((await exit()).status, 400);
    assert.deepEqual(boothOccupancy(db, 'battery'), current);
    assert.equal(db.prepare("SELECT timer_paused_at FROM booth WHERE inspection = 'battery'").get().timer_paused_at, null);
    assert.deepEqual(db.prepare("SELECT num FROM inspection_history WHERE inspection = 'battery'").all(), [{ num: 1 }]);
  });

  it('PATCH /api/admin/booths/:type/:boothNum/timer pauses and resumes only the displayed timer', async () => {
    await enterBooth();
    const before = boothOccupancy(db, 'battery');
    const logBefore = db.prepare(`
      SELECT entered_at, exited_at FROM booth_log
      WHERE inspection = 'battery' AND booth_num = 1 AND exited_at IS NULL
    `).get();

    const pause = await client.patch('/api/admin/booths/battery/1/timer', {
      body: { ...before, paused: true },
      cookie: officialCookie,
    });
    assert.equal(pause.status, 200);

    const paused = db.prepare(`
      SELECT entered_at, timer_paused_at, timer_paused_ms FROM booth
      WHERE inspection = 'battery' AND booth_num = 1
    `).get();
    assert.equal(paused.entered_at, before.entered_at);
    assert.ok(paused.timer_paused_at > 0);
    assert.equal(paused.timer_paused_ms, 0);
    const duplicatePause = await client.patch('/api/admin/booths/battery/1/timer', {
      body: { ...before, paused: true },
      cookie: officialCookie,
    });
    assert.equal(duplicatePause.status, 409);

    const pausedAt = Date.now() - 5_000;
    db.prepare(`
      UPDATE booth SET timer_paused_at = ?, timer_paused_ms = 2_000
      WHERE inspection = 'battery' AND booth_num = 1
    `).run(pausedAt);

    const resume = await client.patch('/api/admin/booths/battery/1/timer', {
      body: { ...before, paused: false },
      cookie: officialCookie,
    });
    assert.equal(resume.status, 200);

    const resumed = db.prepare(`
      SELECT entered_at, timer_paused_at, timer_paused_ms FROM booth
      WHERE inspection = 'battery' AND booth_num = 1
    `).get();
    assert.equal(resumed.entered_at, before.entered_at);
    assert.equal(resumed.timer_paused_at, null);
    assert.ok(resumed.timer_paused_ms >= 7_000);
    const duplicateResume = await client.patch('/api/admin/booths/battery/1/timer', {
      body: { ...before, paused: false },
      cookie: officialCookie,
    });
    assert.equal(duplicateResume.status, 409);
    assert.deepEqual(db.prepare(`
      SELECT entered_at, exited_at FROM booth_log
      WHERE inspection = 'battery' AND booth_num = 1 AND exited_at IS NULL
    `).get(), logBefore);
  });

  it('PATCH /api/admin/booths/:type/:boothNum rejects deactivating occupied booth', async () => {
    await enterBooth();
    // Booth 1 is occupied by entry 1
    const res = await client.patch('/api/admin/booths/battery/1', {
      body: { active: false },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const [booth] = await booths.json();
    assert.equal(booth.active, 1);
    assert.equal(booth.occupied_by, 1);
  });

  it('PATCH /api/admin/booths/:type/config rejects decreasing when booth occupied', async () => {
    await expandBooths();
    await enterBooth(2, 3);
    const shrink = () => client.patch('/api/admin/booths/battery/config', {
      body: { count: 1 }, cookie: chiefCookie,
    });
    assert.equal((await shrink()).status, 400);
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    assert.equal((await booths.json()).find(b => b.booth_num === 3)?.occupied_by, 2);
    const exit = await client.post('/api/admin/booths/battery/3/exit', {
      cookie: officialCookie, body: boothOccupancy(db, 'battery', 3),
    });
    assert.equal(exit.status, 200);
    assert.equal((await shrink()).status, 200);
  });

  it('POST /api/admin/booths/:type/:boothNum/exit completes inspection', async () => {
    await exitBooth();
    // Verify booth is empty
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    const booth1 = data.find(b => b.booth_num === 1);
    assert.equal(booth1.occupied_by, null);
    assert.equal(booth1.timer_paused_at, null);
    assert.equal(booth1.timer_paused_ms, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM inspection_history WHERE num = 1 AND inspection = 'battery'").get().n, 1);
  });

  it('POST /api/admin/booths/:type/:boothNum/exit rejects if booth empty', async () => {
    const res = await client.post('/api/admin/booths/battery/1/exit', {
      cookie: officialCookie, body: { occupied_by: 1, entered_at: 1 },
    });
    assert.equal(res.status, 409);
  });
});

describe('DELETE /api/admin/history/:type', () => {
  it('clears history and resets booths', async () => {
    await exitBooth();
    await enterBooth(2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inspection_history WHERE inspection = 'battery'").get().n, 1);
    const res = await client.delete('/api/admin/history/battery', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    // Verify history is cleared
    const history = db.prepare("SELECT * FROM inspection_history WHERE inspection = 'battery'").all();
    assert.equal(history.length, 0);
    // Verify booths are reset (occupied_by = null)
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    for (const booth of data) {
      assert.equal(booth.occupied_by, null);
    }
  });
});

describe('Statistics', () => {
  const statsTeam = 91;
  let statsBase;

  beforeEach(() => {
    const year = CURRENT_YEAR;
    statsBase = Date.now() + 10_000;
    const insertQueueLog = db.prepare(
      'INSERT INTO queue_log (event, num, inspection, timestamp, year) VALUES (?, ?, ?, ?, ?)'
    );
    insertQueueLog.run('register', statsTeam, 'battery', statsBase + 100, year);
    insertQueueLog.run('cancel', statsTeam, 'battery', statsBase + 200, year);
    insertQueueLog.run('register', statsTeam, 'electric', statsBase + 300, year);
    insertQueueLog.run('enter', statsTeam, 'battery', statsBase + 500, year);
    insertQueueLog.run('enter', statsTeam, 'electric', statsBase + 900, year);

    const insertBoothLog = db.prepare(
      'INSERT INTO booth_log (num, inspection, booth_num, entered_at, exited_at, created_at, year) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    insertBoothLog.run(statsTeam, 'battery', 1, statsBase + 500, statsBase + 800, statsBase + 500, year);
    insertBoothLog.run(statsTeam, 'electric', 1, statsBase + 900, statsBase + 1400, statsBase + 900, year);
  });

  it('GET /api/admin/stats/timerange returns time range', async () => {
    const res = await client.get('/api/admin/stats/timerange', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.from <= statsBase + 100);
    assert.ok(data.to >= statsBase + 1400);
  });

  it('uses fixed Asia/Seoul year boundaries independent of the process timezone', async () => {
    const historicalYear = CURRENT_YEAR - 1;
    const { from, to, toExclusive } = competitionYearBounds(historicalYear);
    const insert = db.prepare(
      'INSERT INTO queue_log (event, num, inspection, timestamp, year) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('register', 801, 'battery', from - 1, historicalYear);
    insert.run('register', 802, 'battery', from, historicalYear);
    insert.run('register', 803, 'battery', to, historicalYear);
    insert.run('register', 804, 'battery', toExclusive, historicalYear);
    try {
      const res = await client.get(`/api/admin/stats/timerange?year=${historicalYear}`, { cookie: officialCookie });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { from, to });
    } finally {
      db.prepare('DELETE FROM queue_log WHERE year = ? AND num BETWEEN 801 AND 804').run(historicalYear);
    }
  });

  it('GET /api/admin/stats returns exact aggregate counts', async () => {
    const res = await client.get('/api/admin/stats', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    const stats = data.find(d => d.num === statsTeam);
    assert.deepEqual(stats, {
      num: statsTeam,
      registrations: 2,
      cancellations: 1,
      entries: 2,
      totalOccupyTime: 800,
    });
  });

  it('GET /api/admin/stats filters by inspection type', async () => {
    const res = await client.get('/api/admin/stats?inspection=battery', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const stats = data.find(d => d.num === statsTeam);
    assert.deepEqual(stats, {
      num: statsTeam,
      registrations: 1,
      cancellations: 1,
      entries: 1,
      totalOccupyTime: 300,
    });
  });

  it('GET /api/admin/stats/:num returns an ordered team timeline and summary', async () => {
    const res = await client.get(`/api/admin/stats/${statsTeam}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.summary, {
      registrations: 2,
      cancellations: 1,
      entries: 2,
      totalOccupyTime: 800,
    });
    assert.deepEqual(data.timeline.map(e => e.event), [
      'register', 'cancel', 'register', 'enter', 'exit', 'enter', 'exit',
    ]);
    assert.deepEqual(data.timeline.map(e => e.timestamp), [
      100, 200, 300, 500, 800, 900, 1400,
    ].map(offset => statsBase + offset));
    assert.ok(data.timeline.every(event => event.inspection && event.timestamp));
  });

  it('rejects malformed, repeated and reversed time bounds in both statistics views', async () => {
    for (const query of ['from=x', 'to=Infinity', 'to=', 'to=1.5', 'from=2&from=3', 'from=4&to=3']) {
      for (const path of ['/api/admin/stats', `/api/admin/stats/${statsTeam}`]) {
        const res = await client.get(`${path}?${query}`, { cookie: officialCookie });
        assert.equal(res.status, 400, `${path}?${query}`);
      }
    }
  });

  it('counts only complete sessions while showing their individual inclusive boundary events', async () => {
    const get = async (path, from, to) => {
      const res = await client.get(
        `/api/admin/stats${path}?from=${statsBase + from}&to=${statsBase + to}&inspection=battery`,
        { cookie: officialCookie },
      );
      assert.equal(res.status, 200);
      return res.json();
    };
    for (const [from, to, events, duration] of [
      [500, 500, ['enter'], 0], [600, 800, ['exit'], 0], [500, 800, ['enter', 'exit'], 300],
    ]) {
      const detail = await get(`/${statsTeam}`, from, to);
      const all = await get('', from, to);
      const row = all.find(r => r.num === statsTeam);
      assert.equal(row?.totalOccupyTime ?? 0, duration);
      assert.equal(detail.summary.totalOccupyTime, duration);
      assert.deepEqual(detail.timeline.map(e => e.event), events);
    }
  });

  it('GET /api/admin/stats/:num applies the requested time range', async () => {
    const res = await client.get(
      `/api/admin/stats/${statsTeam}?from=${statsBase + 150}&to=${statsBase + 600}`,
      { cookie: officialCookie }
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.summary, {
      registrations: 1,
      cancellations: 1,
      entries: 1,
      totalOccupyTime: 0,
    });
    assert.deepEqual(data.timeline.map(e => e.event), ['cancel', 'register', 'enter']);
    assert.deepEqual(data.timeline.map(e => e.timestamp), [
      statsBase + 200,
      statsBase + 300,
      statsBase + 500,
    ]);
  });

  it('GET /api/admin/stats/:num timeline shows enter of an in-progress (not-yet-exited) session under a to filter', async () => {
    // Regression: an occupied booth (entered, exited_at IS NULL) must appear
    // as an "enter" timeline event immediately — not only once it exits. The
    // stats page always sends a `to` filter, so a `to`-gated exited_at check
    // used to hide open sessions until 출차.
    await client.post('/api/admin/register/electric', {
      body: { num: 3, phone: '01055551234' },
      cookie: chiefCookie,
    });
    const enterRes = await client.post('/api/admin/booths/electric/1/enter', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(enterRes.status, 200);

    // Booth is now occupied and NOT exited.
    const to = Date.now() + 60000; // window end in the near future
    const res = await client.get(`/api/admin/stats/3?from=0&to=${to}&inspection=electric`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const events = data.timeline.map(e => e.event);
    assert.ok(events.includes('enter'), 'open session enter event should be visible under a to filter');
    assert.ok(!events.includes('exit'), 'no exit event yet for an in-progress session');
  });
});
