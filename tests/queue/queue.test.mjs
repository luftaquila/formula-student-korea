import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { INSPECTIONS } from '../../competition/modules/queue/index.mjs';
import {
  startQueue,
  registerTeam,
  teamStore,
  studentCookie,
  officialCookie,
  chiefCookie,
  adminCookie,
  queueOperatorCookie,
  queueManagerCookie,
  inspectionManagerCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

let fixture, baseUrl, client, db;

before(async () => {
  fixture = await startQueue();
  ({ baseUrl, client, db } = fixture);
});

after(() => fixture?.close());

describe('INSPECTIONS export', () => {
  it('contains 8 inspection types', () => {
    assert.equal(Object.keys(INSPECTIONS).length, 8);
    assert.ok(INSPECTIONS.battery);
    assert.ok(INSPECTIONS.electric);
    assert.ok(INSPECTIONS.chassis);
    assert.ok(INSPECTIONS.tilting);
    assert.ok(INSPECTIONS.braking);
    assert.ok(INSPECTIONS.noise);
    assert.ok(INSPECTIONS.rain);
    assert.ok(INSPECTIONS.report);
  });

  it('keys carry the operational display order and the accumulator name', () => {
    assert.deepEqual(Object.keys(INSPECTIONS), [
      'chassis', 'battery', 'electric', 'tilting', 'rain', 'noise', 'braking', 'report',
    ]);
    assert.equal(INSPECTIONS.battery, '축전지');
  });
});

describe('GET /api/health', () => {
  it('returns 200 "ok"', async () => {
    const res = await client.get('/api/health');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  });
});

describe('Explicit Queue permissions and kiosk scope', () => {
  it('separates operation, management, Inspection, and device registration access', async () => {
    const operate = await client.get('/api/admin/all', { cookie: queueOperatorCookie });
    assert.equal(operate.status, 200);
    const historyRead = await client.get('/api/admin/history/status', { cookie: queueOperatorCookie });
    assert.equal(historyRead.status, 200);

    const manageDenied = await client.get('/api/admin/priority/battery', { cookie: queueOperatorCookie });
    assert.equal(manageDenied.status, 403);
    const manageAllowed = await client.get('/api/admin/priority/battery', { cookie: queueManagerCookie });
    assert.equal(manageAllowed.status, 200);
    const historyResetDenied = await client.delete('/api/admin/history/not-a-type', { cookie: queueOperatorCookie });
    assert.equal(historyResetDenied.status, 403);

    const inspectionDenied = await client.get('/api/admin/all', { cookie: inspectionManagerCookie });
    assert.equal(inspectionDenied.status, 403);

    const humanRegisterDenied = await client.post('/api/admin/register/not-a-type', {
      cookie: queueOperatorCookie,
      body: { num: 1, phone: '01012345678' },
    });
    assert.equal(humanRegisterDenied.status, 403);
    const humanRegisterAllowed = await client.post('/api/admin/register/not-a-type', {
      cookie: queueManagerCookie,
      body: { num: 1, phone: '01012345678' },
    });
    assert.equal(humanRegisterAllowed.status, 400);

    const kioskRegister = await client.post('/api/admin/register/not-a-type', {
      cookie: 'fsk_device=queue-device-token',
      body: { num: 1, phone: '01012345678' },
    });
    assert.equal(kioskRegister.status, 400);
    const kioskCannotUseAnotherMethod = await client.get('/api/admin/register/not-a-type', {
      cookie: 'fsk_device=queue-device-token',
    });
    assert.equal(kioskCannotUseAnotherMethod.status, 403);
    const otherKioskDenied = await client.post('/api/admin/register/not-a-type', {
      cookie: 'fsk_device=registration-device-token',
      body: { num: 1, phone: '01012345678' },
    });
    assert.equal(otherKioskDenied.status, 403);
    const kioskCannotOperate = await client.get('/api/admin/all', {
      cookie: 'fsk_device=queue-device-token',
    });
    assert.equal(kioskCannotOperate.status, 403);
  });

  it('protects the settings SPA route at the server boundary', async () => {
    const anonymous = await fetch(`${baseUrl}/settings`, { redirect: 'manual' });
    assert.equal(anonymous.status, 302);
    assert.equal(anonymous.headers.get('location'), '/');

    const operator = await fetch(`${baseUrl}/settings`, {
      headers: { Cookie: queueOperatorCookie },
      redirect: 'manual',
    });
    assert.equal(operator.status, 302);
    assert.equal(operator.headers.get('location'), '/');
  });
});

describe('GET /api/active', () => {
  it('returns active inspections (all 8 active by default)', async () => {
    const res = await client.get('/api/active');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 8);
  });

  it('lists them in INSPECTIONS key order, not table insertion order', async () => {
    const res = await client.get('/api/active');
    const data = await res.json();
    assert.deepEqual(data.map((row) => row.type), Object.keys(INSPECTIONS));
    assert.deepEqual(data.map((row) => row.name), Object.values(INSPECTIONS));
    for (const row of data) {
      assert.equal(Object.hasOwn(row, 'sms'), false);
      assert.equal(Object.hasOwn(row, 'sms_rank'), false);
      assert.equal(Object.hasOwn(row, 'cancel_penalty'), false);
    }
  });

  it('does not expose inspection rows outside the canonical type list', async () => {
    db.prepare("INSERT INTO inspection (type, name, active) VALUES ('retired-preview', '은퇴 검차', TRUE)").run();
    try {
      const res = await client.get('/api/active');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.map((row) => row.type), Object.keys(INSPECTIONS));
    } finally {
      db.prepare("DELETE FROM inspection WHERE type = 'retired-preview'").run();
    }
  });
});

describe('GET /api/booths/all', () => {
  it('returns all booth states', async () => {
    const res = await client.get('/api/booths/all');
    assert.equal(res.status, 200);
    const data = await res.json();
    for (const type of Object.keys(INSPECTIONS)) {
      assert.ok(Array.isArray(data[type]), `expected array for ${type}`);
      assert.equal(data[type].length, 1); // 1 booth per type by default
    }
  });
});

describe('GET /api/booths/:type', () => {
  it('returns booths for specific type', async () => {
    const res = await client.get('/api/booths/battery');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 1);
    assert.equal(data[0].booth_num, 1);
    assert.equal(data[0].active, 1);
    assert.equal(data[0].occupied_by, null);
  });

  it('rejects invalid type', async () => {
    const res = await client.get('/api/booths/invalid');
    assert.equal(res.status, 400);
  });
});

describe('GET /api/state/:num', () => {
  it('checks only the given team for state and registration', async (t) => {
    const list = t.mock.method(teamStore, 'moduleEntries');
    const lookup = t.mock.method(teamStore, 'getByNumber');
    const state = await client.get('/api/state/1');
    assert.equal(state.status, 200);
    const rejected = await client.post('/api/admin/register/battery', {
      body: { num: 999, phone: '01012345678' }, cookie: chiefCookie,
    });
    assert.equal(rejected.status, 400);
    assert.equal(list.mock.callCount(), 0);
    assert.deepEqual(lookup.mock.calls.map(call => call.arguments).filter(([, , opts]) => !opts.includeInactive), [
      [CURRENT_YEAR, 1, { includeInactive: false }],
      [CURRENT_YEAR, 999, { includeInactive: false }],
    ]);
  });

  it('returns an empty current-year state for an entry without waits', async () => {
    const res = await client.get('/api/state/1');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, { year: CURRENT_YEAR, queues: [] });
  });

  it('does not retain the retired phone-credential POST contract', async () => {
    const res = await client.post('/api/state/1', { body: { phone: '01012345678' } });
    assert.equal(res.status, 404);
  });

  it('rejects non-existent entry', async () => {
    const res = await client.get('/api/state/999');
    assert.equal(res.status, 400);
  });
});

describe('Auth enforcement', () => {
  it('POST /api/admin/register/:type without auth returns 401', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
    });
    assert.equal(res.status, 401);
  });

  // Role boundary: student rejected from official-level endpoints
  it('student is rejected from official-level endpoints (403)', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: studentCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level registration endpoint (403)', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  // Role boundary: official rejected from chief-level endpoints
  it('official is rejected from chief-level priority endpoint (403)', async () => {
    const res = await client.post('/api/admin/priority/battery', {
      body: { num: 1 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level inspection toggle (403)', async () => {
    const res = await client.patch('/api/admin/inspection/battery', {
      body: { active: true },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level visibility toggle (403)', async () => {
    const res = await client.patch('/api/admin/inspection/battery/visibility', {
      body: { visible: true },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level booth config (403)', async () => {
    const res = await client.patch('/api/admin/booths/battery/config', {
      body: { count: 3 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level settings (403)', async () => {
    const res = await client.patch('/api/admin/settings/battery', {
      body: { cancelPenalty: 10 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level history delete (403)', async () => {
    const res = await client.delete('/api/admin/history/battery', {
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('official is rejected from chief-level ignore setting (403)', async () => {
    const res = await client.put('/api/admin/inspection/battery/ignore', {
      body: { ignore_priority: true },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });
});

describe('GET /api/admin/all', () => {
  it('normalizes missing and malformed settings identically for the list and detail', async () => {
    const before = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'inspection:rain:%'").all();
    try {
      db.prepare("DELETE FROM settings WHERE key = 'inspection:rain:sms_rank'").run();
      db.prepare("UPDATE settings SET value = '-1' WHERE key = 'inspection:rain:cancel_penalty'").run();
      db.prepare("UPDATE settings SET value = 'true' WHERE key = 'inspection:rain:sms'").run();
      const all = await (await client.get('/api/admin/all', { cookie: officialCookie })).json();
      const rain = all.find(item => item.type === 'rain');
      assert.deepEqual([rain.sms, rain.sms_rank, rain.cancel_penalty], [1, 3, 10]);
      const detail = await (await client.get('/api/admin/settings/rain', { cookie: officialCookie })).json();
      assert.deepEqual(detail, { sms: true, smsRank: 3, cancelPenalty: 10 });
    } finally {
      for (const { key, value } of before) {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
      }
    }
  });

  it('returns all 8 inspection types', async () => {
    const res = await client.get('/api/admin/all', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.length, 8);
    const types = data.map(d => d.type);
    for (const type of Object.keys(INSPECTIONS)) {
      assert.ok(types.includes(type));
    }
  });
});

describe('GET /api/admin/inspection/:type', () => {
  it('returns empty queue', async () => {
    const res = await client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });
});

describe('PATCH /api/admin/inspection/:type', () => {
  it('toggles active state to false', async () => {
    const res = await client.patch('/api/admin/inspection/rain', {
      body: { active: false },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    // Verify
    const active = await client.get('/api/active');
    const data = await active.json();
    assert.equal(data.length, 7);
    assert.ok(!data.some(d => d.type === 'rain'));
    const publicQueues = await (await client.get('/api/public/queues')).json();
    assert.equal(publicQueues.queues.some((queue) => queue.type === 'rain'), false);
  });

  it('toggles active state back to true', async () => {
    const res = await client.patch('/api/admin/inspection/rain', {
      body: { active: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const active = await client.get('/api/active');
    const data = await active.json();
    assert.equal(data.length, 8);
  });
});

describe('PATCH /api/admin/inspection/:type/visibility', () => {
  it('toggles hidden_from_register', async () => {
    const res = await client.patch('/api/admin/inspection/rain/visibility', {
      body: { hidden: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    // Verify via all inspections
    const all = await client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const rain = data.find(d => d.type === 'rain');
    assert.equal(rain.hidden_from_register, 1);
    const publicQueues = await (await client.get('/api/public/queues')).json();
    assert.equal(publicQueues.queues.some((queue) => queue.type === 'rain'), false);
  });

  it('toggles hidden_from_register back to false', async () => {
    const res = await client.patch('/api/admin/inspection/rain/visibility', {
      body: { hidden: false },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const all = await client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const rain = data.find(d => d.type === 'rain');
    assert.equal(rain.hidden_from_register, 0);
  });
});

describe('GET /api/logs', () => {
  it('requires admin role (official gets 403)', async () => {
    const res = await client.get('/api/logs', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });

  it('returns logs for admin', async () => {
    const res = await client.get('/api/logs', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.logs));
    assert.equal(data.service, 'queue');
    assert.equal(typeof data.total, 'number');
  });
});

describe('GET /api/events', () => {
  it('returns SSE stream (public)', async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));
    controller.abort();
  });

  it('broadcasts penalty invalidation without protected penalty data', async () => {
    const year = CURRENT_YEAR;
    db.prepare(`
      INSERT OR REPLACE INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(3, 'electric', year, Date.now() + 600000, '01033334444', Date.now());

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    try {
      const init = await reader.read();
      assert.match(decoder.decode(init.value), /event: init/);

      const clear = await client.delete('/api/admin/penalties/electric/3', { cookie: officialCookie });
      assert.equal(clear.status, 200);

      const event = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('penalty SSE timeout')), 2000)),
      ]);
      const payload = decoder.decode(event.value);
      assert.match(payload, /event: penalties/);
      assert.match(payload, /data: \{\}/);
      assert.doesNotMatch(payload, /01033334444|queue_timestamp|electric/);
    } finally {
      controller.abort();
    }
  });
});

describe('Validation edge cases', () => {
  it('rejects invalid entry number in register', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: -1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects missing phone in register', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid inspection type', async () => {
    const res = await client.post('/api/admin/register/nonexistent', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid priority value', async () => {
    const res = await client.post('/api/admin/priority/battery', {
      body: { num: 1, priority: -1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects deleting non-existent priority', async () => {
    const res = await client.delete('/api/admin/priority/electric', {
      body: { num: 99 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('GET /api/state/:num (with registered entry)', () => {
  const fixture = useTestApp(startQueue);
  before(() => registerTeam(fixture.client, 1, 'battery'));

  it('returns overall and cohort ranks using only the entry number', async () => {
    const res = await fixture.client.get('/api/state/1');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.year, CURRENT_YEAR);
    assert.equal(data.queues.length, 1);
    assert.equal(data.queues[0].type, 'battery');
    assert.equal(data.queues[0].name, INSPECTIONS.battery);
    assert.equal(typeof data.queues[0].isReinspection, 'boolean');
    for (const field of ['rank', 'total', 'groupRank', 'groupTotal']) {
      assert.ok(Number.isInteger(data.queues[0][field]), `${field} should be an integer`);
    }
  });

  it('keeps the stable type and total when its inspection display is inactive', async () => {
    fixture.db.prepare("UPDATE inspection SET active = FALSE WHERE type = 'battery'").run();
    try {
      const res = await fixture.client.get('/api/state/1');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.queues[0].type, 'battery');
      assert.equal(data.queues[0].name, INSPECTIONS.battery);
      assert.ok(data.queues[0].total >= 1);
    } finally {
      fixture.db.prepare("UPDATE inspection SET active = TRUE WHERE type = 'battery'").run();
    }
  });

  it('returns every inspection wait independently for a multi-registered entry', async () => {
    // Clean up entry 3 state
    fixture.db.prepare("DELETE FROM current_inspection WHERE num = 3").run();
    fixture.db.prepare("DELETE FROM cancel_penalty WHERE num = 3").run();

    // Register entry 3 in both battery and report (report is always compatible)
    await fixture.client.post('/api/admin/register/battery', {
      cookie: chiefCookie,
      body: { num: 3, phone: '01033333333' },
    });
    await fixture.client.post('/api/admin/register/report', {
      cookie: chiefCookie,
      body: { num: 3, phone: '01033333333' },
    });

    const res = await fixture.client.get('/api/state/3');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.queues.map((item) => item.type), ['battery', 'report']);
    assert.deepEqual(data.queues.map((item) => item.name), [INSPECTIONS.battery, INSPECTIONS.report]);
    assert.ok(data.queues.every((item) => ['rank', 'total', 'groupRank', 'groupTotal']
      .every((field) => Number.isInteger(item[field]))));
    assert.equal(Object.hasOwn(data, 'queue'), false);
    assert.equal(Object.hasOwn(data, 'rank'), false);
  });
});

describe('Year isolation', () => {
  it('queue queries filter by current year', async () => {
    // Register entry 2 — should use current year automatically
    await client.post('/api/admin/register/tilting', {
      body: { num: 2, phone: '01022222222' },
      cookie: chiefCookie,
    });
    const queue = await client.get('/api/admin/inspection/tilting', { cookie: officialCookie });
    const data = await queue.json();
    assert.ok(data.some(e => e.num === 2), 'entry should be in tilting queue');

    // Verify year column is present
    assert.equal(data[0].year, CURRENT_YEAR, 'year column should be current year');
  });

  it('stats APIs filter by year even when no from/to range is supplied', async () => {
    const year = 2033;
    const otherYear = 2034;
    const now = Date.now();
    db.prepare("INSERT INTO queue_log (event, num, inspection, timestamp, year) VALUES (?, ?, ?, ?, ?)")
      .run('register', 777, 'battery', now, year);
    db.prepare("INSERT INTO queue_log (event, num, inspection, timestamp, year) VALUES (?, ?, ?, ?, ?)")
      .run('register', 778, 'battery', now, otherYear);
    db.prepare("INSERT INTO booth_log (num, inspection, booth_num, entered_at, exited_at, created_at, year) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(777, 'battery', 1, now, now + 1000, now, year);
    db.prepare("INSERT INTO booth_log (num, inspection, booth_num, entered_at, exited_at, created_at, year) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(778, 'battery', 1, now, now + 1000, now, otherYear);

    const statsRes = await client.get(`/api/admin/stats?year=${year}`, { cookie: officialCookie });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.ok(stats.some((row) => row.num === 777), 'selected year row should be included');
    assert.ok(!stats.some((row) => row.num === 778), 'other year row should be excluded');

    const detailRes = await client.get(`/api/admin/stats/778?year=${year}`, { cookie: officialCookie });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.summary.registrations, 0);
    assert.equal(detail.timeline.length, 0);
  });
});

describe('Public endpoint rate limiting', () => {
  const fixture = useTestApp(startQueue);
  it('returns 429 after 30 requests to /api/state/:num', async () => {
    let lastStatus;
    for (let i = 0; i < 35; i++) {
      const res = await fixture.client.get('/api/state/1');
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }
    assert.equal(lastStatus, 429, 'should rate limit after 30 requests');
  });
});
