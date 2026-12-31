import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.resolve('../../competition/modules/queue/index.mjs'));
const Database = require('better-sqlite3');
import {
  tmpDbPath,
  makeAuthCookie,
  createClient,
  startServer,
  stopServer,
  cleanup,
  setupTestEnv,
  TRUST_JWT,
  TEST_SECRET,
  TEST_SITE_ENV,
} from '../helpers/test-utils.mjs';
import { createQueueApp, INSPECTIONS } from '../../competition/modules/queue/index.mjs';
import { competitionYearBounds, currentCompetitionYear } from '../../shared/common/competition-year.mjs';

function withFailureTimeout(promise, label, timeoutMs = 2_000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const CURRENT_YEAR = currentCompetitionYear();

function boothVisit(db, type, booth = 1) {
  return db.prepare('SELECT occupied_by, entered_at FROM booth WHERE inspection = ? AND booth_num = ?').get(type, booth);
}

const TEST_TEAMS = {
  1: { id: 1, num: 1, univ: '서울대', team: '팀A', active: true },
  2: { id: 2, num: 2, univ: '카이스트', team: '팀B', active: true },
  3: { id: 3, num: 3, univ: '연세대', team: '팀C', active: true },
};
const teamStore = {
  moduleEntries: () => TEST_TEAMS,
  getByNumber: (_year, num, { includeInactive = false } = {}) => {
    if (Number(num) === 999) return null;
    const team = TEST_TEAMS[num]
      ?? { id: Number(num), num: Number(num), univ: '테스트대', team: `팀${num}`, active: true };
    return team.active || includeInactive ? team : null;
  },
};

setupTestEnv();

let server, baseUrl, client, db, dbPath, loadSmsConfig;
const studentCookie = makeAuthCookie({ email: 'student@test.com', name: 'Student', role: 'student' });
const officialCookie = makeAuthCookie({ email: 'official@test.com', name: 'Official', role: 'official' });
const chiefCookie = makeAuthCookie({ email: 'chief@test.com', name: 'Chief', role: 'chief' });
const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
const queueOperatorCookie = makeAuthCookie({
  email: 'queue-operator@test.com', name: 'Queue Operator', role: 'official', permissions: ['queue.operate'],
});
const queueManagerCookie = makeAuthCookie({
  email: 'queue-manager@test.com', name: 'Queue Manager', role: 'official', permissions: ['queue.manage'],
});
const inspectionManagerCookie = makeAuthCookie({
  email: 'inspection-manager@test.com', name: 'Inspection Manager', role: 'official', permissions: ['inspection.manage'],
});

const SMS_CONFIG = {
  naver_cloud_access_key: 'access',
  naver_cloud_secret_key: 'secret',
  naver_cloud_sms_service_id: 'service',
  phone_number_sms_sender: '01000000000',
};

function successfulSmsTransport() {
  const requests = [];
  let nextResponse = { status: 202, body: 'accepted' };
  return {
    requests,
    failNext() {
      nextResponse = { status: 500, body: 'provider rejected request' };
    },
    request(options, callback) {
      let body = '';
      const request = new EventEmitter();
      request.setTimeout = () => request;
      request.write = (chunk) => { body += chunk; };
      request.destroy = () => {};
      request.end = () => {
        const responseData = nextResponse;
        nextResponse = { status: 202, body: 'accepted' };
        requests.push({ options, body: JSON.parse(body) });
        const response = new EventEmitter();
        response.statusCode = responseData.status;
        callback(response);
        queueMicrotask(() => {
          response.emit('data', responseData.body);
          response.emit('end');
        });
      };
      return request;
    },
  };
}

const validateDevice = async (token) => {
  if (token === 'queue-device-token') {
    return { valid: true, id: 'queue-tablet', name: 'Queue Tablet', scope: 'kiosk.queue.register' };
  }
  if (token === 'registration-device-token') {
    return { valid: true, id: 'registration-tablet', name: 'Registration Tablet', scope: 'kiosk.registration.register' };
  }
  return { valid: false };
};

before(async () => {
  dbPath = tmpDbPath();
  const result = createQueueApp({ dbPath, validateUser: TRUST_JWT, validateDevice, teamStore });
  db = result.db;
  loadSmsConfig = result.loadSmsConfig;
  const started = await startServer(result.app);
  server = started.server;
  baseUrl = started.baseUrl;
  client = createClient(baseUrl);
});

after(async () => {
  await stopServer(server);
  db.close();
  cleanup(dbPath);
});

// ─── INSPECTIONS export ─────────────────────────────────────────────────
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

// ─── Public endpoints ───────────────────────────────────────────────────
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

describe('TeamStore activity failure auditing', () => {
  it('returns controlled failures for every mutation/read lookup site and preserves the query-port error', async () => {
    db.prepare(`
      INSERT OR REPLACE INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (2, 'battery', ?, ?, '01022223333', ?)
    `).run(CURRENT_YEAR, Date.now() + 600_000, Date.now() - 60_000);
    const originalLookup = teamStore.getByNumber;
    teamStore.getByNumber = () => { throw new Error('injected queue team lookup failure'); };
    try {
      const mutation = await client.post('/api/admin/priority/battery', {
        body: { num: 2, priority: 1 },
        cookie: chiefCookie,
      });
      assert.equal(mutation.status, 500);
      assert.equal(await mutation.text(), '팀 활성 상태를 확인할 수 없습니다.');

      const register = await client.post('/api/admin/register/battery', {
        body: { num: 2, phone: '01022223333' },
        cookie: chiefCookie,
      });
      assert.equal(register.status, 500);
      assert.equal(await register.text(), '팀 활성 상태를 확인할 수 없습니다.');

      const restore = await client.post('/api/admin/penalties/battery/2/restore', { cookie: officialCookie });
      assert.equal(restore.status, 500);
      assert.equal(await restore.text(), '팀 활성 상태를 확인할 수 없습니다.');

      const read = await client.get(`/api/admin/stats/2?year=${CURRENT_YEAR}`, { cookie: officialCookie });
      assert.equal(read.status, 500);
      assert.equal(await read.text(), '팀 활성 상태를 확인할 수 없습니다.');

      const logs = db.prepare(`
        SELECT action, detail FROM logs
        WHERE level = 'warn' AND action IN ('priority.set', 'queue.register', 'penalty.restore', 'stats.view')
          AND detail LIKE '%canonical_team_lookup%'
        ORDER BY id
      `).all();
      assert.deepEqual(logs.map((row) => row.action), [
        'priority.set', 'queue.register', 'penalty.restore', 'stats.view',
      ]);
      for (const row of logs) {
        assert.deepEqual(JSON.parse(row.detail), {
          error: 'injected queue team lookup failure',
          phase: 'canonical_team_lookup',
          year: CURRENT_YEAR,
          team_num: 2,
        });
      }
    } finally {
      teamStore.getByNumber = originalLookup;
      db.prepare("DELETE FROM cancel_penalty WHERE num = 2 AND inspection = 'battery' AND year = ?").run(CURRENT_YEAR);
    }
  });
});

describe('Queue mutation database preflight auditing', () => {
  it('returns controlled audited failures for cancel, priority delete, and booth entry lookups', async () => {
    const isolatedPath = tmpDbPath();
    const rawDb = new Database(isolatedPath);
    let failingLookup = null;
    const proxyDb = new Proxy(rawDb, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql) => {
            if (failingLookup && sql.includes(failingLookup)) {
              throw new Error(`injected queue preflight failure: ${failingLookup}`);
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const created = createQueueApp({ db: proxyDb, validateUser: TRUST_JWT, teamStore });
    const started = await startServer(created.app);
    const isolated = createClient(started.baseUrl);
    try {
      failingLookup = "SELECT value FROM settings WHERE key = ?";
      const cancel = await isolated.post('/api/admin/cancel/battery', {
        body: { num: 2 }, cookie: officialCookie,
      });
      assert.equal(cancel.status, 500);
      assert.equal(await cancel.text(), '서버 오류가 발생했습니다.');

      failingLookup = 'SELECT priority FROM team_priority';
      const priority = await isolated.delete('/api/admin/priority/battery', {
        body: { num: 2 }, cookie: chiefCookie,
      });
      assert.equal(priority.status, 500);
      assert.equal(await priority.text(), '서버 오류가 발생했습니다.');

      failingLookup = "SELECT value FROM settings WHERE key = ?";
      const booth = await isolated.post('/api/admin/booths/battery/1/enter', {
        body: { num: 2 }, cookie: officialCookie,
      });
      assert.equal(booth.status, 500);
      assert.equal(await booth.text(), '서버 오류가 발생했습니다.');
      failingLookup = null;

      const warnings = rawDb.prepare(`
        SELECT action, target, detail FROM logs
        WHERE level = 'warn' AND action IN ('queue.cancel', 'priority.delete', 'booth.enter')
        ORDER BY id
      `).all();
      assert.deepEqual(warnings.map((row) => row.action), [
        'queue.cancel', 'priority.delete', 'booth.enter',
      ]);
      for (const row of warnings) {
        const detail = JSON.parse(row.detail);
        assert.equal(detail.phase, 'mutation_preflight');
        assert.equal(detail.year, CURRENT_YEAR);
        assert.equal(detail.team_num, 2);
        assert.match(detail.error, /injected queue preflight failure/);
        assert.equal(row.target, '#2');
      }
    } finally {
      failingLookup = null;
      await stopServer(started.server);
      for (const timer of created.timers || []) clearInterval(timer);
      created.closeSse?.();
      rawDb.close();
      cleanup(isolatedPath);
    }
  });
});

describe('Queue business rejection auditing', () => {
  it('persists inactive-team and unavailable-SMS rejection context', async () => {
    const beforeId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM logs').get().id;
    const priority = await client.post('/api/admin/priority/battery', {
      body: { num: 999, priority: 7 },
      cookie: chiefCookie,
    });
    assert.equal(priority.status, 409);

    const booth = await client.post('/api/admin/booths/battery/1/enter', {
      body: { num: 999 },
      cookie: officialCookie,
    });
    assert.equal(booth.status, 409);

    const sms = await client.patch('/api/admin/settings/battery', {
      body: { sms: true },
      cookie: chiefCookie,
    });
    assert.equal(sms.status, 400);

    const warnings = db.prepare(`
      SELECT action, target, detail FROM logs
      WHERE id > ? AND level = 'warn'
        AND action IN ('priority.set', 'booth.enter', 'settings.sms')
      ORDER BY id
    `).all(beforeId);
    assert.deepEqual(warnings.map((row) => row.action), [
      'priority.set', 'booth.enter', 'settings.sms',
    ]);
    const [priorityDetail, boothDetail, smsDetail] = warnings.map((row) => JSON.parse(row.detail));
    assert.deepEqual(priorityDetail, {
      error: 'inactive_or_missing_team',
      reason: 'inactive_or_missing_team',
      year: CURRENT_YEAR,
      team_num: 999,
      inspection: 'battery',
      requested_priority: 7,
    });
    assert.deepEqual(boothDetail, {
      error: 'inactive_or_missing_team',
      reason: 'inactive_or_missing_team',
      year: CURRENT_YEAR,
      team_num: 999,
      inspection: 'battery',
      booth: 1,
    });
    assert.deepEqual(smsDetail, {
      error: 'sms_configuration_unavailable',
      reason: 'sms_configuration_unavailable',
      requested_enabled: true,
      inspection: 'battery',
    });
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

// ─── Auth enforcement ───────────────────────────────────────────────────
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

// ─── Inspection management ──────────────────────────────────────────────
describe('GET /api/admin/all', () => {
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

// ─── Queue registration ─────────────────────────────────────────────────
describe('POST /api/admin/register/:type', () => {
  it('registers entry to queue', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    // Verify queue
    const queue = await client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    const data = await queue.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].num, 1);
  });

  it('rejects duplicate registration', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('allows report + other inspection simultaneously', async () => {
    const res = await client.post('/api/admin/register/report', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const inspections = db.prepare(
      'SELECT inspection FROM current_inspection WHERE num = ? ORDER BY inspection'
    ).all(1).map(row => row.inspection);
    assert.deepEqual(inspections, ['battery', 'report']);
  });

  it('allows battery + chassis simultaneously', async () => {
    const res = await client.post('/api/admin/register/chassis', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const inspections = db.prepare(
      'SELECT inspection FROM current_inspection WHERE num = ? ORDER BY inspection'
    ).all(1).map(row => row.inspection);
    assert.deepEqual(inspections, ['battery', 'chassis', 'report']);
  });

  it('rejects other incompatible combinations', async () => {
    // Entry 1 has battery + report + chassis, try to add electric
    const res = await client.post('/api/admin/register/electric', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects inactive inspection', async () => {
    // Deactivate rain
    await client.patch('/api/admin/inspection/rain', {
      body: { active: false },
      cookie: chiefCookie,
    });
    const res = await client.post('/api/admin/register/rain', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
    // Re-activate
    await client.patch('/api/admin/inspection/rain', {
      body: { active: true },
      cookie: chiefCookie,
    });
  });

  it('rejects non-existent entry', async () => {
    const res = await client.post('/api/admin/register/battery', {
      body: { num: 999, phone: '01099999999' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('applies cancel penalty (register after cancel)', async () => {
    // Register entry 2 to electric
    await client.post('/api/admin/register/electric', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    // Cancel it (applies penalty)
    await client.post('/api/admin/cancel/electric', {
      body: { num: 2 },
      cookie: officialCookie,
    });
    // Try to re-register immediately - should be 403 (penalty)
    const res = await client.post('/api/admin/register/electric', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 403);
    // Clean up penalty for future tests
    db.prepare("DELETE FROM cancel_penalty WHERE num = 2").run();
  });
});

describe('POST /api/admin/inspection/:type/:num/last-call', () => {
  it('sends an immediate-entry SMS within the provider byte limit and audits outcomes', async () => {
    const isolatedPath = tmpDbPath();
    const transport = successfulSmsTransport();
    const created = createQueueApp({
      dbPath: isolatedPath,
      validateUser: TRUST_JWT,
      teamStore,
      smsConfig: SMS_CONFIG,
      smsRequest: transport.request,
    });
    const started = await startServer(created.app);
    const isolated = createClient(started.baseUrl);
    try {
      const registered = await isolated.post('/api/admin/register/electric', {
        body: { num: 2, phone: '01022223333' },
        cookie: queueManagerCookie,
      });
      assert.equal(registered.status, 201, await registered.clone().text());

      const response = await isolated.post('/api/admin/inspection/electric/2/last-call', {
        cookie: queueOperatorCookie,
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(transport.requests.length, 1);
      assert.equal(transport.requests[0].body.type, 'SMS');
      assert.deepEqual(transport.requests[0].body.messages, [{ to: '01022223333' }]);
      assert.equal(
        transport.requests[0].body.content,
        `[${TEST_SITE_ENV.SITE_SHORT_NAME} ${CURRENT_YEAR}]\n2번 전기 검차 지금 즉시 입차하세요.\n미입차시 취소 페널티가 부여됩니다.`,
      );

      const log = created.db.prepare(`
        SELECT level, action, actor_name, target, detail
        FROM logs WHERE action = 'queue.last_call' ORDER BY id DESC LIMIT 1
      `).get();
      assert.equal(log.level, 'info');
      assert.equal(log.actor_name, 'Queue Operator');
      assert.equal(log.target, '#2');
      assert.deepEqual(JSON.parse(log.detail), {
        team: {
          id: 2,
          year: CURRENT_YEAR,
          number: 2,
          university: '카이스트',
          name: '팀B',
          active: true,
        },
        year: CURRENT_YEAR,
        inspection: 'electric',
        status: 202,
        response: 'accepted',
      });

      transport.failNext();
      const failed = await isolated.post('/api/admin/inspection/electric/2/last-call', {
        cookie: queueOperatorCookie,
      });
      assert.equal(failed.status, 502);
      assert.equal(await failed.text(), '문자 발송에 실패했습니다.');
      assert.equal(transport.requests.length, 2);
      const failedLog = created.db.prepare(`
        SELECT level, target, detail FROM logs
        WHERE action = 'queue.last_call' ORDER BY id DESC LIMIT 1
      `).get();
      assert.equal(failedLog.level, 'warn');
      assert.equal(failedLog.target, '#2');
      assert.deepEqual(JSON.parse(failedLog.detail), {
        team: {
          id: 2,
          year: CURRENT_YEAR,
          number: 2,
          university: '카이스트',
          name: '팀B',
          active: true,
        },
        error: 'provider rejected request',
        code: 'SMS_SEND_FAILED',
        status: 500,
        year: CURRENT_YEAR,
        team_num: 2,
        inspection: 'electric',
      });
    } finally {
      for (const timer of created.timers || []) clearInterval(timer);
      created.closeSse?.();
      await stopServer(started.server);
      created.db.close();
      cleanup(isolatedPath);
    }
  });

  it('fails closed and audits when SMS configuration is unavailable', async () => {
    const isolatedPath = tmpDbPath();
    const created = createQueueApp({ dbPath: isolatedPath, validateUser: TRUST_JWT, teamStore });
    const started = await startServer(created.app);
    const isolated = createClient(started.baseUrl);
    try {
      const registered = await isolated.post('/api/admin/register/chassis', {
        body: { num: 3, phone: '01033334444' },
        cookie: queueManagerCookie,
      });
      assert.equal(registered.status, 201, await registered.clone().text());

      const response = await isolated.post('/api/admin/inspection/chassis/3/last-call', {
        cookie: queueOperatorCookie,
      });
      assert.equal(response.status, 503);
      assert.equal(await response.text(), 'SMS 설정을 사용할 수 없습니다.');

      const log = created.db.prepare(`
        SELECT level, target, detail FROM logs
        WHERE action = 'queue.last_call' ORDER BY id DESC LIMIT 1
      `).get();
      assert.equal(log.level, 'warn');
      assert.equal(log.target, '#3');
      assert.deepEqual(JSON.parse(log.detail), {
        team: {
          id: 3,
          year: CURRENT_YEAR,
          number: 3,
          university: '연세대',
          name: '팀C',
          active: true,
        },
        error: 'sms_configuration_unavailable',
        year: CURRENT_YEAR,
        team_num: 3,
        inspection: 'chassis',
      });
    } finally {
      for (const timer of created.timers || []) clearInterval(timer);
      created.closeSse?.();
      await stopServer(started.server);
      created.db.close();
      cleanup(isolatedPath);
    }
  });
});

// ─── Queue cancellation ─────────────────────────────────────────────────
describe('POST /api/admin/cancel/:type', () => {
  it('cancels entry from queue', async () => {
    // Cancel entry 1 from report queue
    const res = await client.post('/api/admin/cancel/report', {
      body: { num: 1 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    // Verify report queue is empty
    const queue = await client.get('/api/admin/inspection/report', { cookie: officialCookie });
    const data = await queue.json();
    assert.ok(!data.some(d => d.num === 1));
  });

  it('applies penalty on cancel', async () => {
    // Entry 1 should have cancel penalty on report now
    const penalty = db.prepare("SELECT * FROM cancel_penalty WHERE num = 1 AND inspection = 'report'").get();
    assert.ok(penalty);
    assert.ok(penalty.until > Date.now());
    assert.equal(penalty.phone, '01012345678');
    const originalRegister = db.prepare("SELECT timestamp FROM queue_log WHERE num = 1 AND inspection = 'report' AND event = 'register' ORDER BY id DESC").get();
    assert.equal(penalty.queue_timestamp, originalRegister.timestamp);
    // Clean up
    db.prepare("DELETE FROM cancel_penalty WHERE num = 1 AND inspection = 'report'").run();
  });

  it('handles current inspection state', async () => {
    // Entry 1 currently has battery,chassis (report was cancelled)
    const types = db.prepare("SELECT inspection FROM current_inspection WHERE num = 1").all().map((row) => row.inspection);
    assert.ok(!types.includes('report'));
    assert.ok(types.includes('battery'));
    assert.ok(types.includes('chassis'));
  });

  it('rejects non-existent entry in queue', async () => {
    const res = await client.post('/api/admin/cancel/electric', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });
});

// ─── Active cancel penalties ───────────────────────────────────────────
describe('Active cancel penalty management', () => {
  it('requires official permission', async () => {
    const unauthenticated = await client.get('/api/admin/penalties');
    assert.equal(unauthenticated.status, 401);

    const student = await client.get('/api/admin/penalties', { cookie: studentCookie });
    assert.equal(student.status, 403);
  });

  it('GET /api/admin/penalties returns only active penalties for the current year', async () => {
    const year = CURRENT_YEAR;
    const now = Date.now();
    db.prepare('DELETE FROM cancel_penalty').run();
    db.prepare(`
      INSERT INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(2, 'battery', year, now + 600000, '01098765432', now - 60000);
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)').run(3, 'electric', year, now - 1000);
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)').run(1, 'report', year - 1, now + 600000);

    const res = await client.get('/api/admin/penalties', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, [{
      num: 2,
      inspection: 'battery',
      inspection_name: '축전지',
      until: now + 600000,
      can_restore: 1,
    }]);
  });

  it('DELETE /api/admin/penalties/:type/:num clears an active penalty', async () => {
    const res = await client.delete('/api/admin/penalties/battery/2', { cookie: officialCookie });
    assert.equal(res.status, 200);

    const penalty = db.prepare("SELECT 1 FROM cancel_penalty WHERE num = 2 AND inspection = 'battery'").get();
    assert.equal(penalty, undefined);
    const audit = db.prepare("SELECT * FROM logs WHERE action = 'penalty.clear' AND target = '#2' ORDER BY id DESC").get();
    assert.ok(audit);
    assert.equal(audit.actor_role, 'official');
  });

  it('rejects invalid penalty targets', async () => {
    const invalidType = await client.delete('/api/admin/penalties/unknown/2', { cookie: officialCookie });
    assert.equal(invalidType.status, 400);

    const invalidNum = await client.delete('/api/admin/penalties/battery/not-a-number', { cookie: officialCookie });
    assert.equal(invalidNum.status, 400);
  });

  it('returns 404 when no active penalty exists', async () => {
    const res = await client.delete('/api/admin/penalties/battery/2', { cookie: officialCookie });
    assert.equal(res.status, 404);
    assert.equal(await res.text(), '적용 중인 페널티가 없습니다.');
    db.prepare('DELETE FROM cancel_penalty').run();
  });

  it('POST /api/admin/penalties/:type/:num/restore restores the original queue timestamp and clears the penalty', async () => {
    const register = await client.post('/api/admin/register/noise', {
      body: { num: 3, phone: '01033334444' },
      cookie: chiefCookie,
    });
    assert.equal(register.status, 201);
    const year = CURRENT_YEAR;
    const original = db.prepare("SELECT phone, timestamp FROM inspection_queue WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year);

    const cancel = await client.post('/api/admin/cancel/noise', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(cancel.status, 200);

    // 취소 후 등록된 팀보다 앞선 원래 타임스탬프로 돌아가는지 확인한다.
    db.prepare("INSERT INTO inspection_queue (inspection, num, phone, timestamp, year) VALUES (?, ?, ?, ?, ?)")
      .run('noise', 2, '01022223333', original.timestamp + 60000, year);
    db.prepare("INSERT INTO current_inspection (num, inspection, phone, year) VALUES (?, ?, ?, ?)")
      .run(2, 'noise', '01022223333', year);

    const restore = await client.post('/api/admin/penalties/noise/3/restore', { cookie: officialCookie });
    assert.equal(restore.status, 200);

    const restored = db.prepare("SELECT phone, timestamp FROM inspection_queue WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year);
    assert.deepEqual(restored, original);
    assert.equal(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year), undefined);
    assert.ok(db.prepare("SELECT 1 FROM current_inspection WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year));
    assert.ok(db.prepare("SELECT 1 FROM queue_log WHERE event = 'restore' AND inspection = 'noise' AND num = 3 AND year = ?").get(year));
    const queue = await client.get('/api/admin/inspection/noise', { cookie: officialCookie });
    assert.deepEqual((await queue.json()).map((entry) => entry.num), [3, 2]);
    const stats = await client.get('/api/admin/stats/3', { cookie: officialCookie });
    assert.ok((await stats.json()).timeline.some((event) => event.event === 'restore'));
    const audit = db.prepare("SELECT * FROM logs WHERE action = 'penalty.restore' AND target = '#3' ORDER BY id DESC").get();
    assert.equal(audit.actor_role, 'official');

    db.prepare("DELETE FROM inspection_queue WHERE inspection = 'noise' AND num IN (2, 3) AND year = ?").run(year);
    db.prepare("DELETE FROM current_inspection WHERE inspection = 'noise' AND num IN (2, 3) AND year = ?").run(year);
    db.prepare("DELETE FROM queue_log WHERE inspection = 'noise' AND num = 3 AND year = ?").run(year);
  });

  it('does not restore a legacy penalty without original queue data', async () => {
    const year = CURRENT_YEAR;
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)')
      .run(3, 'noise', year, Date.now() + 600000);

    const restore = await client.post('/api/admin/penalties/noise/3/restore', { cookie: officialCookie });
    assert.equal(restore.status, 409);
    assert.equal(await restore.text(), '취소 당시 대기열 정보가 없어 원래 순번으로 복구할 수 없습니다.');
    assert.ok(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year));
    db.prepare("DELETE FROM cancel_penalty WHERE inspection = 'noise' AND num = 3 AND year = ?").run(year);
  });

  it('keeps the penalty when its inspection is inactive', async () => {
    const year = CURRENT_YEAR;
    db.prepare(`
      INSERT INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(3, 'rain', year, Date.now() + 600000, '01033334444', Date.now() - 60000);
    db.prepare("UPDATE inspection SET active = 0 WHERE type = 'rain'").run();

    try {
      const restore = await client.post('/api/admin/penalties/rain/3/restore', { cookie: officialCookie });
      assert.equal(restore.status, 400);
      assert.equal(await restore.text(), '대기열이 비활성화 상태입니다.');
      assert.ok(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year));
      assert.equal(db.prepare("SELECT 1 FROM inspection_queue WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year), undefined);
      assert.equal(db.prepare("SELECT 1 FROM current_inspection WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year), undefined);
    } finally {
      db.prepare("UPDATE inspection SET active = 1 WHERE type = 'rain'").run();
      db.prepare("DELETE FROM cancel_penalty WHERE inspection = 'rain' AND num = 3 AND year = ?").run(year);
      db.prepare("DELETE FROM inspection_queue WHERE inspection = 'rain' AND num = 3 AND year = ?").run(year);
      db.prepare("DELETE FROM current_inspection WHERE inspection = 'rain' AND num = 3 AND year = ?").run(year);
    }
  });

  it('keeps the penalty when restoring would violate concurrent registration rules', async () => {
    const year = CURRENT_YEAR;
    db.prepare("INSERT INTO current_inspection (num, inspection, phone, year) VALUES (?, ?, ?, ?)")
      .run(3, 'electric', '01033334444', year);
    db.prepare(`
      INSERT INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(3, 'battery', year, Date.now() + 600000, '01033334444', Date.now() - 60000);

    const restore = await client.post('/api/admin/penalties/battery/3/restore', { cookie: officialCookie });
    assert.equal(restore.status, 400);
    assert.match(await restore.text(), /이미 전기 검차에 등록된 엔트리/);
    assert.ok(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'battery' AND num = 3 AND year = ?").get(year));
    assert.equal(db.prepare("SELECT 1 FROM inspection_queue WHERE inspection = 'battery' AND num = 3 AND year = ?").get(year), undefined);

    db.prepare("DELETE FROM current_inspection WHERE num = 3 AND year = ?").run(year);
    db.prepare("DELETE FROM cancel_penalty WHERE num = 3 AND year = ?").run(year);
  });
});

// ─── Priority management ────────────────────────────────────────────────
describe('Priority management', () => {
  it('GET /api/admin/priority/:type returns empty initially', async () => {
    const res = await client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('POST /api/admin/priority/:type sets priority', async () => {
    const res = await client.post('/api/admin/priority/battery', {
      body: { num: 1, priority: 1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    // Verify
    const list = await client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].num, 1);
    assert.equal(data[0].priority, 1);
  });

  it('DELETE /api/admin/priority/:type removes priority', async () => {
    const res = await client.delete('/api/admin/priority/battery', {
      body: { num: 1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const list = await client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 0);
  });

  it('DELETE /api/admin/priority/:type/all clears all priorities', async () => {
    // Add multiple priorities
    await client.post('/api/admin/priority/battery', {
      body: { num: 1, priority: 1 },
      cookie: chiefCookie,
    });
    await client.post('/api/admin/priority/battery', {
      body: { num: 2, priority: 2 },
      cookie: chiefCookie,
    });
    const res = await client.delete('/api/admin/priority/battery/all', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const list = await client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 0);
  });
});

// ─── Ignore settings ────────────────────────────────────────────────────
describe('PUT /api/admin/inspection/:type/ignore', () => {
  it('sets ignore_priority', async () => {
    const res = await client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_priority', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const all = await client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const battery = data.find(d => d.type === 'battery');
    assert.equal(battery.ignore_priority, 1);
    // Reset
    await client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_priority', value: false },
      cookie: chiefCookie,
    });
  });

  it('sets ignore_reinspection', async () => {
    const res = await client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_reinspection', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const all = await client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const battery = data.find(d => d.type === 'battery');
    assert.equal(battery.ignore_reinspection, 1);
    // Reset
    await client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_reinspection', value: false },
      cookie: chiefCookie,
    });
  });

  it('rejects invalid field', async () => {
    const res = await client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'invalid_field', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });
});

// ─── Booth management ───────────────────────────────────────────────────
describe('Booth management', () => {
  it('GET /api/admin/booths/:type returns booth list', async () => {
    const res = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 1);
  });

  it('PATCH /api/admin/booths/:type/config increases booth count', async () => {
    const res = await client.patch('/api/admin/booths/battery/config', {
      body: { count: 3 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    assert.equal(data.length, 3);
  });

  it('PATCH /api/admin/booths/:type/:boothNum toggles booth active', async () => {
    const res = await client.patch('/api/admin/booths/battery/2', {
      body: { active: false },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    const booth2 = data.find(b => b.booth_num === 2);
    assert.equal(booth2.active, 0);
    // Re-activate
    await client.patch('/api/admin/booths/battery/2', {
      body: { active: true },
      cookie: officialCookie,
    });
  });

  it('POST /api/admin/booths/:type/:boothNum/enter moves entry from queue to booth', async () => {
    // Entry 1 is in battery queue from registration tests
    const res = await client.post('/api/admin/booths/battery/1/enter', {
      body: { num: 1 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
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
    const res = await client.post('/api/admin/booths/battery/2/enter', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/booths/:type/:boothNum/enter rejects if booth occupied', async () => {
    // Register entry 2 to battery first
    await client.post('/api/admin/register/battery', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    // Try to enter booth 1 which is occupied by entry 1
    const res = await client.post('/api/admin/booths/battery/1/enter', {
      body: { num: 2 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PATCH /api/admin/booths/:type/:boothNum/timer pauses and resumes only the displayed timer', async () => {
    const before = db.prepare(`
      SELECT occupied_by, entered_at FROM booth
      WHERE inspection = 'battery' AND booth_num = 1
    `).get();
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
    // Booth 1 is occupied by entry 1
    const res = await client.patch('/api/admin/booths/battery/1', {
      body: { active: false },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PATCH /api/admin/booths/:type/config rejects decreasing when booth occupied', async () => {
    // We have 3 booths, booth 1 occupied. Try to reduce to 1 - booth 3 isn't occupied
    // but going from 3 to 1 would try to remove booths 3 and 2, booth 2 is not occupied
    // Actually booth 1 is occupied but it's the lowest. Removing highest first: 3, 2 (not occupied).
    // Let's occupy booth 3 to make this fail
    // Entry 2 is in battery queue, enter it to booth 3
    await client.post('/api/admin/booths/battery/3/enter', {
      body: { num: 2 },
      cookie: officialCookie,
    });
    // Now try to decrease from 3 to 1 - would remove booth 3 (occupied) first
    const res = await client.patch('/api/admin/booths/battery/config', {
      body: { count: 1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/booths/:type/:boothNum/exit completes inspection', async () => {
    const res = await client.post('/api/admin/booths/battery/1/exit', {
      cookie: officialCookie, body: boothVisit(db, 'battery'),
    });
    assert.equal(res.status, 200);
    // Verify booth is empty
    const booths = await client.get('/api/admin/booths/battery', { cookie: officialCookie });
    const data = await booths.json();
    const booth1 = data.find(b => b.booth_num === 1);
    assert.equal(booth1.occupied_by, null);
    assert.equal(booth1.timer_paused_at, null);
    assert.equal(booth1.timer_paused_ms, 0);
  });

  it('POST /api/admin/booths/:type/:boothNum/exit rejects if booth empty', async () => {
    const res = await client.post('/api/admin/booths/battery/1/exit', {
      cookie: officialCookie, body: boothVisit(db, 'battery'),
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/booths/:type/:boothNum/exit records history', async () => {
    // Entry 1 should have inspection_history record from the exit above
    const history = db.prepare("SELECT * FROM inspection_history WHERE num = 1 AND inspection = 'battery'").all();
    assert.ok(history.length > 0);
  });

});

// ─── History ────────────────────────────────────────────────────────────
describe('DELETE /api/admin/history/:type', () => {
  it('clears history and resets booths', async () => {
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

describe('Booth visit identity', () => {
  const url = '/api/admin/booths/battery/1';

  async function setup(t) {
    const file = tmpDbPath();
    const app = createQueueApp({ dbPath: file, validateUser: TRUST_JWT, teamStore });
    const started = await startServer(app.app);
    const api = createClient(started.baseUrl);
    t.after(async () => {
      await stopServer(started.server);
      for (const timer of app.timers) clearInterval(timer);
      app.db.close();
      cleanup(file);
    });
    async function enter(num) {
      const registered = await api.post('/api/admin/register/battery', {
        cookie: chiefCookie, body: { num, phone: '01012345678' },
      });
      assert.equal(registered.status, 201);
      const entered = await api.post(url + '/enter', { cookie: officialCookie, body: { num } });
      assert.equal(entered.status, 200);
      return boothVisit(app.db, 'battery');
    }
    const exit = (body) => api.post(url + '/exit', { cookie: officialCookie, body });
    return { api, db: app.db, enter, exit };
  }

  it('rejects delayed timer and exit requests for the previous visit', async (t) => {
    const { api, db, enter, exit } = await setup(t);
    const first = await enter(1);
    assert.equal((await exit(first)).status, 200);
    const second = await enter(2);

    const pause = await api.patch(url + '/timer', { cookie: officialCookie, body: { ...first, paused: true } });
    assert.equal(pause.status, 409);
    assert.equal((await exit(first)).status, 409);
    assert.equal((await exit({ ...second, entered_at: second.entered_at - 1 })).status, 409);
    assert.equal((await exit()).status, 400);
    assert.deepEqual(boothVisit(db, 'battery'), second);
    const booth = db.prepare("SELECT timer_paused_at FROM booth WHERE inspection = 'battery' AND booth_num = 1").get();
    assert.equal(booth.timer_paused_at, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inspection_history').get().n, 1);
  });

  it('allows re-entry after a history reset and preserves completed visits', async (t) => {
    const { api, db, enter, exit } = await setup(t);
    assert.equal((await exit(await enter(2))).status, 200);
    await enter(1);
    assert.equal((await api.delete('/api/admin/history/battery', { cookie: chiefCookie })).status, 200);
    assert.deepEqual(db.prepare('SELECT num FROM booth_log').all(), [{ num: 2 }]);
    assert.equal((await exit(await enter(1))).status, 200);
    assert.deepEqual(db.prepare('SELECT num FROM inspection_history').all(), [{ num: 1 }]);
  });
});

// ─── Statistics ─────────────────────────────────────────────────────────
describe('Statistics', () => {
  const statsTeam = 91;
  let statsBase;

  before(() => {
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

    // Cleanup: exit so later state is clean.
    await client.post('/api/admin/booths/electric/1/exit', { cookie: officialCookie, body: boothVisit(db, 'electric') });
  });
});

// ─── Settings ───────────────────────────────────────────────────────────
describe('Per-inspection queue settings', () => {
  it('GET /api/admin/settings/:type returns defaults for that inspection', async () => {
    const res = await client.get('/api/admin/settings/battery', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, { sms: false, smsRank: 3, cancelPenalty: 10 });
  });

  it('PATCH /api/admin/settings/:type rejects SMS enable without provider config', async () => {
    const res = await client.patch('/api/admin/settings/battery', {
      body: { sms: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('enables SMS only for the selected inspection when provider config is available', async () => {
    const isolatedPath = tmpDbPath();
    const created = createQueueApp({
      dbPath: isolatedPath,
      validateUser: TRUST_JWT,
      teamStore,
      smsConfig: {
        naver_cloud_access_key: 'access',
        naver_cloud_secret_key: 'secret',
        naver_cloud_sms_service_id: 'service',
        phone_number_sms_sender: '01000000000',
      },
    });
    const started = await startServer(created.app);
    const isolated = createClient(started.baseUrl);
    try {
      const updated = await isolated.patch('/api/admin/settings/battery', {
        body: { sms: true }, cookie: chiefCookie,
      });
      assert.equal(updated.status, 200);
      assert.deepEqual(await updated.json(), { sms: true, smsRank: 3, cancelPenalty: 10 });
      const electric = await isolated.get('/api/admin/settings/electric', { cookie: officialCookie });
      assert.deepEqual(await electric.json(), { sms: false, smsRank: 3, cancelPenalty: 10 });
    } finally {
      for (const timer of created.timers || []) clearInterval(timer);
      await stopServer(started.server);
      created.closeSse?.();
      created.db.close();
      cleanup(isolatedPath);
    }
  });

  // 회귀: 제공자 설정 조회 실패가 검차별 sms 값을 덮어쓰면 안 된다. 예전에는 실패 경로에서
  // sms=FALSE를 영속화해서 email 부팅 레이스 한 번에 관리자가 켠 SMS가 조용히 꺼졌다.
  it('a failing loadSmsConfig must not overwrite per-inspection SMS settings', async () => {
    db.prepare("UPDATE settings SET value = 'TRUE' WHERE key = 'inspection:battery:sms'").run();
    // EMAIL_SERVER 미지정 → 컨테이너 DNS(http://email:9900)로 나가 연결 실패(transient)
    await loadSmsConfig();
    const value = db.prepare("SELECT value FROM settings WHERE key = 'inspection:battery:sms'").get().value;
    assert.equal(value, 'TRUE', 'fetch failure must not flip the setting off');
    db.prepare("UPDATE settings SET value = 'FALSE' WHERE key = 'inspection:battery:sms'").run();
  });

  it('updates SMS rank and cancel penalty independently for each inspection', async () => {
    const res = await client.patch('/api/admin/settings/battery', {
      body: { smsRank: 5, cancelPenalty: 7 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { sms: false, smsRank: 5, cancelPenalty: 7 });

    const battery = await client.get('/api/admin/settings/battery', { cookie: officialCookie });
    const electric = await client.get('/api/admin/settings/electric', { cookie: officialCookie });
    assert.deepEqual(await battery.json(), { sms: false, smsRank: 5, cancelPenalty: 7 });
    assert.deepEqual(await electric.json(), { sms: false, smsRank: 3, cancelPenalty: 10 });

    await client.patch('/api/admin/settings/battery', {
      body: { smsRank: 3, cancelPenalty: 10 },
      cookie: chiefCookie,
    });
  });

  it('rejects unknown inspection types, fields, and out-of-range values', async () => {
    const unknown = await client.get('/api/admin/settings/unknown', { cookie: officialCookie });
    assert.equal(unknown.status, 400);
    const inherited = await client.get('/api/admin/settings/constructor', { cookie: officialCookie });
    assert.equal(inherited.status, 400);
    const inheritedPatch = await client.patch('/api/admin/settings/constructor', {
      body: { sms: false, smsRank: 3, cancelPenalty: 10 }, cookie: chiefCookie,
    });
    assert.equal(inheritedPatch.status, 400);
    const unknownField = await client.patch('/api/admin/settings/battery', {
      body: { smsRank: 4, global: true }, cookie: chiefCookie,
    });
    assert.equal(unknownField.status, 400);
    const res = await client.patch('/api/admin/settings/battery', {
      body: { smsRank: 11 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
    const res2 = await client.patch('/api/admin/settings/battery', {
      body: { cancelPenalty: 61 },
      cookie: chiefCookie,
    });
    assert.equal(res2.status, 400);
  });

  it('audits every rejected settings update with its request and reason', async () => {
    const beforeId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM logs').get().id;
    const cases = [
      ['/api/admin/settings/constructor', { sms: false, smsRank: 3, cancelPenalty: 10 }, 'invalid_inspection'],
      ['/api/admin/settings/battery', { smsRank: 4, global: true }, 'unknown_fields'],
      ['/api/admin/settings/battery', {}, 'empty_update'],
      ['/api/admin/settings/battery', { sms: 'TRUE' }, 'invalid_sms'],
      ['/api/admin/settings/battery', { smsRank: 11 }, 'invalid_sms_rank'],
      ['/api/admin/settings/battery', { cancelPenalty: 61 }, 'invalid_cancel_penalty'],
    ];
    for (const [path, body] of cases) {
      const response = await client.patch(path, { body, cookie: chiefCookie });
      assert.equal(response.status, 400);
    }

    const warnings = db.prepare(`
      SELECT target, detail FROM logs
      WHERE id > ? AND level = 'warn' AND action = 'settings.update'
      ORDER BY id
    `).all(beforeId);
    assert.equal(warnings.length, cases.length);
    for (let index = 0; index < cases.length; index += 1) {
      const [path, requested, reason] = cases[index];
      const inspection = path.slice(path.lastIndexOf('/') + 1);
      assert.equal(warnings[index].target, inspection);
      assert.deepEqual(JSON.parse(warnings[index].detail), {
        error: 'settings_validation_failed',
        reason,
        inspection,
        requested,
      });
    }
  });

  it('applies the configured cancel penalty only to the matching inspection', async () => {
    await client.patch('/api/admin/settings/battery', {
      body: { cancelPenalty: 1 }, cookie: chiefCookie,
    });
    await client.patch('/api/admin/settings/electric', {
      body: { cancelPenalty: 0 }, cookie: chiefCookie,
    });
    for (const [type, num] of [['battery', 1], ['electric', 2]]) {
      db.prepare('DELETE FROM cancel_penalty WHERE num = ? AND inspection = ? AND year = ?')
        .run(num, type, CURRENT_YEAR);
      const registered = await client.post(`/api/admin/register/${type}`, {
        body: { num, phone: `0100000000${num}` }, cookie: chiefCookie,
      });
      assert.equal(registered.status, 201, await registered.clone().text());
      const cancelled = await client.post(`/api/admin/cancel/${type}`, {
        body: { num }, cookie: officialCookie,
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      assert.deepEqual(await cancelled.json(), { cancelPenalty: type === 'battery' ? 1 : 0 });
    }

    const batteryPenalty = db.prepare(`
      SELECT until FROM cancel_penalty WHERE num = 1 AND inspection = 'battery' AND year = ?
    `).get(CURRENT_YEAR);
    const electricPenalty = db.prepare(`
      SELECT until FROM cancel_penalty WHERE num = 2 AND inspection = 'electric' AND year = ?
    `).get(CURRENT_YEAR);
    assert.ok(batteryPenalty.until > Date.now());
    assert.equal(electricPenalty, undefined);

    db.prepare(`
      UPDATE settings SET value = '10'
      WHERE key IN ('inspection:battery:cancel_penalty', 'inspection:electric:cancel_penalty')
    `).run();
    db.prepare("DELETE FROM cancel_penalty WHERE num = 1 AND inspection = 'battery' AND year = ?").run(CURRENT_YEAR);
  });
});

// ─── Queue sorting ──────────────────────────────────────────────────────
describe('Queue sorting', () => {
  // Clean up remaining state from previous tests
  before(async () => {
    // Clean up: cancel all entries in all queues, reset penalties
    for (const type of Object.keys(INSPECTIONS)) {
      const queue = db.prepare("SELECT num FROM inspection_queue WHERE inspection = ?").all(type);
      for (const entry of queue) {
        await client.post(`/api/admin/cancel/${type}`, {
          body: { num: entry.num },
          cookie: officialCookie,
        });
      }
    }
    db.prepare("DELETE FROM cancel_penalty").run();
    db.prepare("DELETE FROM current_inspection").run();
    // Keep history for entry 2 (it has inspection_history from booth exit)
    // Entry 1's history was cleared in the DELETE /api/admin/history test
  });

  it('sorts queue: first inspection > reinspection, higher priority > lower, FIFO', async () => {
    db.prepare(`
      INSERT OR IGNORE INTO inspection_history (num, inspection, timestamp, year)
      VALUES (2, 'battery', 500, ?)
    `).run(CURRENT_YEAR);

    // Register entry 2 first (reinspection because of history)
    await client.post('/api/admin/register/battery', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });

    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, 'battery', 2, CURRENT_YEAR);

    // Register entry 3 (first inspection)
    await client.post('/api/admin/register/battery', {
      body: { num: 3, phone: '01011112222' },
      cookie: chiefCookie,
    });

    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, 'battery', 3, CURRENT_YEAR);

    // Register entry 1 (first inspection, registered after entry 3)
    await client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(3_000, 'battery', 1, CURRENT_YEAR);

    // Set priority: entry 1 = priority 2, entry 3 = priority 1
    await client.post('/api/admin/priority/battery', {
      body: { num: 1, priority: 2 },
      cookie: chiefCookie,
    });
    await client.post('/api/admin/priority/battery', {
      body: { num: 3, priority: 1 },
      cookie: chiefCookie,
    });

    // Expected order:
    // 1. First inspections sorted by priority then FIFO:
    //    - Entry 3 (first inspection, priority 1)
    //    - Entry 1 (first inspection, priority 2)
    // 2. Reinspections sorted by priority then FIFO:
    //    - Entry 2 (reinspection, priority 999/default)
    const queue = await client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    const data = await queue.json();
    assert.equal(data.length, 3);
    assert.equal(data[0].num, 3, 'first should be entry 3 (first inspection, priority 1)');
    assert.equal(data[1].num, 1, 'second should be entry 1 (first inspection, priority 2)');
    assert.equal(data[2].num, 2, 'third should be entry 2 (reinspection)');
    assert.deepEqual(data.map(({ rank, total, group_rank, group_total }) => ({ rank, total, group_rank, group_total })), [
      { rank: 1, total: 3, group_rank: 1, group_total: 2 },
      { rank: 2, total: 3, group_rank: 2, group_total: 2 },
      { rank: 3, total: 3, group_rank: 1, group_total: 1 },
    ]);

    const publicResponse = await client.get('/api/public/queues');
    assert.equal(publicResponse.status, 200);
    const publicData = await publicResponse.json();
    assert.equal(publicData.year, CURRENT_YEAR);
    const battery = publicData.queues.find((item) => item.type === 'battery');
    assert.deepEqual({
      total: battery.total,
      firstInspectionTotal: battery.firstInspectionTotal,
      reinspectionTotal: battery.reinspectionTotal,
    }, { total: 3, firstInspectionTotal: 2, reinspectionTotal: 1 });
    assert.deepEqual(battery.entries.map((item) => ({
      number: item.number,
      university: item.university,
      name: item.name,
      isReinspection: item.isReinspection,
      rank: item.rank,
      groupRank: item.groupRank,
      groupTotal: item.groupTotal,
    })), [
      { number: 3, university: '연세대', name: '팀C', isReinspection: false, rank: 1, groupRank: 1, groupTotal: 2 },
      { number: 1, university: '서울대', name: '팀A', isReinspection: false, rank: 2, groupRank: 2, groupTotal: 2 },
      { number: 2, university: '카이스트', name: '팀B', isReinspection: true, rank: 3, groupRank: 1, groupTotal: 1 },
    ]);
    assert.equal(battery.entries.some((item) => Object.hasOwn(item, 'phone')), false);

    const ownState = await (await client.get('/api/state/2')).json();
    assert.deepEqual(ownState.queues.find((item) => item.type === 'battery'), {
      type: 'battery',
      name: INSPECTIONS.battery,
      isReinspection: true,
      rank: 3,
      total: 3,
      groupRank: 1,
      groupTotal: 1,
    });
  });
});

// ─── Queue sorting with ignore flags ────────────────────────────────────
describe('Queue sorting with ignore flags', () => {
  // Use a different inspection type than the main sorting test to avoid interference
  const testType = 'noise';

  before(async () => {
    // Clear ALL state: booths, queues, current, penalties
    for (const type of Object.keys(INSPECTIONS)) {
      // Clear booths first
      const booths = db.prepare("SELECT booth_num, occupied_by FROM booth WHERE inspection = ?").all(type);
      for (const b of booths) {
        if (b.occupied_by !== null) {
          db.prepare("UPDATE booth SET occupied_by = NULL, entered_at = NULL WHERE inspection = ? AND booth_num = ?").run(type, b.booth_num);
        }
      }
      // Clear queue tables
      db.prepare("DELETE FROM inspection_queue WHERE inspection = ?").run(type);
    }
    db.prepare("DELETE FROM cancel_penalty").run();
    db.prepare("DELETE FROM current_inspection").run();

    // Ensure the inspection type is active
    await client.patch(`/api/admin/inspection/${testType}`, {
      cookie: chiefCookie,
      body: { active: true },
    });
    // Reset ignore flags
    await client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: false },
    });
    await client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_reinspection', value: false },
    });
    db.prepare(`DELETE FROM team_priority WHERE inspection = ?`).run(testType);
    db.prepare(`DELETE FROM inspection_history WHERE inspection = ?`).run(testType);
  });

  it('ignore_priority makes priority not affect order', async () => {
    // Register entry 1 (no priority = default 999)
    await client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });

    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, testType, 1, CURRENT_YEAR);

    // Register entry 2 with high priority
    await client.post(`/api/admin/priority/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, priority: 1 },
    });
    await client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, phone: '01022222222' },
    });
    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, testType, 2, CURRENT_YEAR);

    // Default: entry 2 (priority 1) should be before entry 1 (priority 999)
    let queue = await client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    let data = await queue.json();
    assert.equal(data[0].num, 2, 'higher priority should be first by default');

    // Enable ignore_priority
    await client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: true },
    });

    // Now should be FIFO: entry 1 first (registered first)
    queue = await client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    data = await queue.json();
    assert.equal(data[0].num, 1, 'with ignore_priority, FIFO should determine order');

    // Cleanup
    await client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 1 } });
    await client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 2 } });
    db.prepare(`DELETE FROM cancel_penalty WHERE inspection = ?`).run(testType);
    db.prepare(`DELETE FROM team_priority WHERE inspection = ?`).run(testType);
    await client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: false },
    });
  });

  it('ignore_reinspection makes reinspection status not affect order', async () => {
    // Create reinspection history for entry 1
    // First do a full cycle: register -> enter booth -> exit booth (records history)
    await client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });
    await client.post(`/api/admin/booths/${testType}/1/enter`, {
      cookie: officialCookie,
      body: { num: 1 },
    });
    await client.post(`/api/admin/booths/${testType}/1/exit`, {
      cookie: officialCookie, body: boothVisit(db, testType),
    });

    // Now register both: entry 1 is reinspection, entry 2 is first
    await client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });

    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, testType, 1, CURRENT_YEAR);

    await client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, phone: '01022222222' },
    });
    db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, testType, 2, CURRENT_YEAR);

    // Default: entry 2 (first inspection) should be before entry 1 (reinspection)
    let queue = await client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    let data = await queue.json();
    assert.equal(data[0].num, 2, 'first inspection should come before reinspection by default');

    // Enable ignore_reinspection
    await client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_reinspection', value: true },
    });

    // Now should be FIFO: entry 1 first (registered first)
    queue = await client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    data = await queue.json();
    assert.equal(data[0].num, 1, 'with ignore_reinspection, FIFO should determine order');

    // Cleanup
    await client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 1 } });
    await client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 2 } });
    db.prepare(`DELETE FROM cancel_penalty WHERE inspection = ?`).run(testType);
  });
});

// ─── Logs endpoint ──────────────────────────────────────────────────────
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

// ─── SSE endpoint ───────────────────────────────────────────────────────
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

// ─── Additional edge cases ──────────────────────────────────────────────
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

// ─── GET /api/state with registered entry ───────────────────────────────
describe('GET /api/state/:num (with registered entry)', () => {
  before(async () => {
    // Ensure entry 1 is registered in battery (may have been cleared by earlier tests)
    const queue = await client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    const data = await queue.json();
    if (!data.some(d => d.num === 1)) {
      // Clear current entry if needed
      const current = db.prepare("SELECT inspection FROM current_inspection WHERE num = 1").all();
      if (current.length) {
        for (const { inspection: type } of current) {
          await client.post(`/api/admin/cancel/${type}`, { body: { num: 1 }, cookie: officialCookie });
        }
        db.prepare("DELETE FROM cancel_penalty WHERE num = 1").run();
      }
      await client.post('/api/admin/register/battery', {
        body: { num: 1, phone: '01012345678' },
        cookie: chiefCookie,
      });
    }
  });

  it('returns overall and cohort ranks using only the entry number', async () => {
    const res = await client.get('/api/state/1');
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
    db.prepare("UPDATE inspection SET active = FALSE WHERE type = 'battery'").run();
    try {
      const res = await client.get('/api/state/1');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.queues[0].type, 'battery');
      assert.equal(data.queues[0].name, INSPECTIONS.battery);
      assert.ok(data.queues[0].total >= 1);
    } finally {
      db.prepare("UPDATE inspection SET active = TRUE WHERE type = 'battery'").run();
    }
  });

  it('returns every inspection wait independently for a multi-registered entry', async () => {
    // Clean up entry 3 state
    db.prepare("DELETE FROM current_inspection WHERE num = 3").run();
    db.prepare("DELETE FROM cancel_penalty WHERE num = 3").run();

    // Register entry 3 in both battery and report (report is always compatible)
    await client.post('/api/admin/register/battery', {
      cookie: chiefCookie,
      body: { num: 3, phone: '01033333333' },
    });
    await client.post('/api/admin/register/report', {
      cookie: chiefCookie,
      body: { num: 3, phone: '01033333333' },
    });

    const res = await client.get('/api/state/3');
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

// ─── Internal API: team deletion ─────────────────────────────────────────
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

// ─── Public endpoint rate limiting ───────────────────────────────────────
// NOTE: This must be the LAST test block because it exhausts the rate limit
// for /api/state/:num, which would cause subsequent tests using that endpoint to get 429.
describe('Public endpoint rate limiting', () => {
  it('returns 429 after 30 requests to /api/state/:num', async () => {
    let lastStatus;
    for (let i = 0; i < 35; i++) {
      const res = await client.get('/api/state/1');
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }
    assert.equal(lastStatus, 429, 'should rate limit after 30 requests');
  });
});

// ─── Legacy → normalized migration ───────────────────────────────────────
describe('Queue legacy → normalized migration', () => {
  const Database = require('better-sqlite3');
  let migPath, migDb;
  const yr = CURRENT_YEAR;

  before(() => {
    migPath = tmpDbPath();
    const seed = new Database(migPath);
    // legacy inspection meta WITH the removed `length` cache column
    seed.exec(`CREATE TABLE inspection (type TEXT PRIMARY KEY, name TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE, length INTEGER NOT NULL DEFAULT 0)`);
    seed.prepare("INSERT INTO inspection (type, name, active, length) VALUES (?, ?, ?, ?)").run('battery', '축전지', 1, 7);
    seed.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('sms', 'TRUE');
      INSERT INTO settings VALUES ('sms_rank', '8');
      INSERT INTO settings VALUES ('cancel_penalty', '6');
    `);
    // legacy `current` (no year column); inspection is a comma list incl. an invalid type
    seed.exec(`CREATE TABLE current (num INTEGER PRIMARY KEY, phone TEXT, inspection TEXT)`);
    seed.prepare("INSERT INTO current (num, phone, inspection) VALUES (?, ?, ?)").run(1, '01011112222', 'battery,braking,bogus');
    // legacy per-inspection queue table
    seed.exec(`CREATE TABLE battery (num INTEGER PRIMARY KEY, phone TEXT, timestamp INTEGER)`);
    seed.prepare("INSERT INTO battery (num, phone, timestamp) VALUES (?, ?, ?)").run(10, '01099998888', 1000);
    seed.prepare("INSERT INTO battery (num, phone, timestamp) VALUES (?, ?, ?)").run(11, '01077776666', 2000);
    // legacy inspection_history with a NON-year-scoped PK
    seed.exec(`CREATE TABLE inspection_history (num INTEGER NOT NULL, inspection TEXT NOT NULL, timestamp INTEGER NOT NULL, PRIMARY KEY (num, inspection))`);
    seed.prepare("INSERT INTO inspection_history (num, inspection, timestamp) VALUES (?, ?, ?)").run(5, 'braking', 1234);
    // 현재 운영 스키마에는 year가 있지만 순번 복구용 컬럼은 없는 상태
    seed.exec(`CREATE TABLE cancel_penalty (
      num INTEGER NOT NULL,
      inspection TEXT NOT NULL,
      year INTEGER NOT NULL,
      until INTEGER NOT NULL,
      PRIMARY KEY (num, inspection, year)
    )`);
    seed.prepare("INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)")
      .run(5, 'braking', yr, Date.now() + 60000);
    seed.close();
  });

  after(() => {
    migDb?.close();
    cleanup(migPath);
  });

  it('migrates legacy current/per-inspection/history into normalized tables and drops legacy tables', () => {
    migDb = createQueueApp({ dbPath: migPath, validateUser: TRUST_JWT }).db;

    // current → current_inspection: comma list split, invalid type dropped, default year applied
    const ci = migDb.prepare("SELECT inspection FROM current_inspection WHERE num = 1 AND year = ? ORDER BY inspection").all(yr).map((r) => r.inspection);
    assert.deepEqual(ci, ['battery', 'braking'], 'comma list split; bogus type filtered out');

    // per-inspection `battery` table → inspection_queue
    const iq = migDb.prepare("SELECT num FROM inspection_queue WHERE inspection = 'battery' AND year = ? ORDER BY num").all(yr).map((r) => r.num);
    assert.deepEqual(iq, [10, 11]);

    // `length` cache column removed from inspection meta
    const insCols = migDb.prepare("PRAGMA table_info(inspection)").all().map((c) => c.name);
    assert.ok(!insCols.includes('length'), 'length cache column removed');
    assert.deepEqual(Object.fromEntries(migDb.prepare(`
      SELECT key, value FROM settings WHERE key LIKE 'inspection:battery:%' ORDER BY key
    `).all().map(({ key, value }) => [key.slice('inspection:battery:'.length), value])), {
      cancel_penalty: '6',
      sms: 'TRUE',
      sms_rank: '8',
    }, 'legacy global settings become every inspection\'s initial settings');

    // inspection_history PK is now year-scoped and the legacy row survived
    const pk = migDb.prepare("PRAGMA table_info(inspection_history)").all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    assert.deepEqual(pk, ['num', 'inspection', 'year', 'timestamp']);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_history WHERE num = 5 AND year = ?").get(yr).c, 1);

    // 기존 페널티 행은 유지하고 복구용 nullable 컬럼을 추가한다.
    const penaltyCols = migDb.prepare("PRAGMA table_info(cancel_penalty)").all().map((c) => c.name);
    assert.ok(penaltyCols.includes('phone'));
    assert.ok(penaltyCols.includes('queue_timestamp'));
    const legacyPenalty = migDb.prepare("SELECT phone, queue_timestamp FROM cancel_penalty WHERE num = 5 AND year = ?").get(yr);
    assert.deepEqual(legacyPenalty, { phone: null, queue_timestamp: null });

    // legacy tables consumed
    const has = (t) => !!migDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(t);
    assert.equal(has('current'), false, 'legacy current consumed');
    assert.equal(has('battery'), false, 'legacy per-inspection table dropped');
    assert.equal(has('settings'), true, 'rollback-compatible settings table retained');

    assert.equal(has('current_legacy'), false, 'legacy current compatibility table is not retained');
  });

  it('is idempotent — re-opening the migrated DB makes no further changes and does not error', () => {
    migDb.prepare("UPDATE settings SET value = '4' WHERE key = 'inspection:battery:cancel_penalty'").run();
    migDb.prepare("UPDATE settings SET value = '10' WHERE key = 'cancel_penalty'").run();
    migDb.close();
    migDb = createQueueApp({ dbPath: migPath, validateUser: TRUST_JWT }).db;
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM current_inspection WHERE num = 1").get().c, 2);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_queue WHERE inspection = 'battery'").get().c, 2);
    assert.equal(migDb.prepare("SELECT COUNT(*) AS c FROM inspection_history WHERE num = 5").get().c, 1);
    assert.equal(
      migDb.prepare("SELECT value FROM settings WHERE key = 'inspection:battery:cancel_penalty'").get().value,
      '4',
    );
    assert.ok(migDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get());
  });

  it('converges an interrupted preview schema to rollback-compatible settings rows', () => {
    const previewPath = tmpDbPath();
    const seed = new Database(previewPath);
    seed.exec(`
      CREATE TABLE inspection (
        type TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        ignore_priority BOOLEAN NOT NULL DEFAULT FALSE,
        ignore_reinspection BOOLEAN NOT NULL DEFAULT FALSE,
        hidden_from_register BOOLEAN NOT NULL DEFAULT FALSE,
        sms BOOLEAN NOT NULL DEFAULT FALSE CHECK(sms IN (0, 1)),
        sms_rank INTEGER NOT NULL DEFAULT 3 CHECK(sms_rank BETWEEN 1 AND 10),
        cancel_penalty INTEGER NOT NULL DEFAULT 10 CHECK(cancel_penalty BETWEEN 0 AND 60)
      );
      INSERT INTO inspection
        (type, name, sms, sms_rank, cancel_penalty)
      VALUES ('battery', '축전지', TRUE, 8, 6);
    `);
    seed.close();

    let created;
    try {
      created = createQueueApp({ dbPath: previewPath, validateUser: TRUST_JWT });
      assert.deepEqual(
        created.db.prepare("PRAGMA table_info(inspection)").all().map(({ name }) => name),
        ['type', 'name', 'active', 'ignore_priority', 'ignore_reinspection', 'hidden_from_register'],
      );
      assert.deepEqual(Object.fromEntries(created.db.prepare(`
        SELECT key, value FROM settings
        WHERE key LIKE 'inspection:battery:%'
        ORDER BY key
      `).all().map(({ key, value }) => [key.slice('inspection:battery:'.length), value])), {
        cancel_penalty: '6',
        sms: 'TRUE',
        sms_rank: '8',
      });
      const normalizedSql = created.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inspection'",
      ).get().sql;
      assert.doesNotMatch(normalizedSql, /sms|cancel_penalty/);

      for (const timer of created.timers || []) clearInterval(timer);
      created.closeSse?.();
      created.db.close();
      created = createQueueApp({ dbPath: previewPath, validateUser: TRUST_JWT });
      assert.equal(
        created.db.prepare("SELECT value FROM settings WHERE key = 'inspection:battery:cancel_penalty'").get().value,
        '6',
      );
      assert.equal(created.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inspection'",
      ).get().sql, normalizedSql);
    } finally {
      for (const timer of created?.timers || []) clearInterval(timer);
      created?.closeSse?.();
      if (created?.db?.open) created.db.close();
      cleanup(previewPath);
    }
  });

  it('removes an old compatibility table even when the original current table is already absent', () => {
    const legacyPath = tmpDbPath();
    const seed = new Database(legacyPath);
    seed.exec(`
      CREATE TABLE current_legacy (
        num INTEGER PRIMARY KEY,
        phone TEXT NOT NULL,
        inspection TEXT NOT NULL
      );
      INSERT INTO current_legacy VALUES (7, '01000000000', 'removed-inspection');
    `);
    seed.close();

    let migrated;
    try {
      migrated = createQueueApp({ dbPath: legacyPath, validateUser: TRUST_JWT }).db;
      assert.equal(
        migrated.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'current_legacy'").get(),
        undefined,
      );
    } finally {
      migrated?.close();
      cleanup(legacyPath);
    }
  });

  it('fails closed instead of dropping a malformed compatibility table', () => {
    const legacyPath = tmpDbPath();
    const injected = new Database(legacyPath);
    injected.exec(`
      CREATE TABLE current (num INTEGER PRIMARY KEY, phone TEXT, inspection TEXT);
      INSERT INTO current VALUES (7, '01000000000', 'battery');
      CREATE TABLE current_legacy (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      INSERT INTO current_legacy VALUES (1, 'must survive');
    `);

    try {
      assert.throws(
        () => createQueueApp({ db: injected, validateUser: TRUST_JWT }),
        /unsupported Queue current_legacy schema: columns=id,payload primaryKey=id/,
      );
      assert.equal(
        injected.prepare("SELECT payload FROM current_legacy WHERE id = 1").get().payload,
        'must survive',
      );
      assert.deepEqual(
        injected.prepare("SELECT num, phone, inspection FROM current WHERE num = 7").get(),
        { num: 7, phone: '01000000000', inspection: 'battery' },
      );
    } finally {
      injected.close();
      cleanup(legacyPath);
    }
  });
});

// ─── Logging audit: 비활성 409 warn / queue.cancel detail / SMS action ────
describe('Queue logging audit', () => {
  const year = CURRENT_YEAR;
  const lastLog = (action, target) => db.prepare(
    "SELECT * FROM logs WHERE action = ? AND target = ? ORDER BY id DESC LIMIT 1",
  ).get(action, target);

  it('warns priority.set when the entry is deactivated (409)', async () => {
    const num = 880;
    TEST_TEAMS[num] = { id: num, num, univ: '비활성대', team: '비활성팀', active: false };
    try {
      const res = await client.post('/api/admin/priority/battery', {
        body: { num, priority: 1 },
        cookie: chiefCookie,
      });
      assert.equal(res.status, 409);
      const log = lastLog('priority.set', `#${num}`);
      assert.equal(log.level, 'warn');
      assert.ok(log.detail.includes('inactive_or_missing_team'));
    } finally {
      delete TEST_TEAMS[num];
    }
  });

  it('warns booth.enter when the entry is deactivated (409)', async () => {
    const num = 881;
    TEST_TEAMS[num] = { id: num, num, univ: '비활성대', team: '비활성팀', active: false };
    try {
      const res = await client.post('/api/admin/booths/battery/1/enter', {
        body: { num },
        cookie: officialCookie,
      });
      assert.equal(res.status, 409);
      const log = lastLog('booth.enter', `#${num}`);
      assert.equal(log.level, 'warn');
      assert.ok(log.detail.includes('inactive_or_missing_team'));
    } finally {
      delete TEST_TEAMS[num];
    }
  });

  it('queue.cancel info detail includes the applied penalty (or penalty:false)', async () => {
    // 결정성: 3번 엔트리의 잔여 상태를 정리하고 새로 등록 → 취소.
    db.prepare("DELETE FROM inspection_queue WHERE num = 3 AND year = ?").run(year);
    db.prepare("DELETE FROM current_inspection WHERE num = 3 AND year = ?").run(year);
    db.prepare("DELETE FROM cancel_penalty WHERE num = 3 AND year = ?").run(year);

    const register = await client.post('/api/admin/register/noise', {
      body: { num: 3, phone: '01033334444' },
      cookie: chiefCookie,
    });
    assert.equal(register.status, 201);
    const registerLog = lastLog('queue.register', '#3');
    assert.deepEqual(JSON.parse(registerLog.detail), {
      team: {
        id: 3,
        year,
        number: 3,
        university: '연세대',
        name: '팀C',
        active: true,
      },
      inspection: 'noise',
      phone: '01033334444',
    });
    const cancel = await client.post('/api/admin/cancel/noise', {
      body: { num: 3 },
      cookie: officialCookie,
    });
    assert.equal(cancel.status, 200);

    const log = lastLog('queue.cancel', '#3');
    assert.equal(log.level, 'info');
    const detail = JSON.parse(log.detail);
    assert.equal(detail.inspection, 'noise');
    assert.ok(Number.isInteger(detail.penalty_minutes) || detail.penalty === false,
      'detail must state the applied penalty minutes or penalty:false');

    db.prepare("DELETE FROM cancel_penalty WHERE num = 3 AND year = ?").run(year);
  });

  it('logs socket failures under the unified sms.send action', async () => {
    const isolatedPath = tmpDbPath();
    let requestFailed;
    let smsAttempts = 0;
    const failed = new Promise((resolve) => { requestFailed = resolve; });
    const smsRequest = () => {
      smsAttempts += 1;
      const request = new EventEmitter();
      request.setTimeout = () => request;
      request.write = () => {};
      request.destroy = () => {};
      request.end = () => queueMicrotask(() => {
        request.emit('error', Object.assign(new Error('simulated SMS socket failure'), { code: 'ECONNRESET' }));
        requestFailed();
      });
      return request;
    };
    const created = createQueueApp({
      dbPath: isolatedPath,
      validateUser: TRUST_JWT,
      teamStore,
      smsRequest,
      smsConfig: {
        naver_cloud_access_key: 'access',
        naver_cloud_secret_key: 'secret',
        naver_cloud_sms_service_id: 'service',
        phone_number_sms_sender: '01000000000',
      },
    });
    const started = await startServer(created.app);
    const isolated = createClient(started.baseUrl);
    try {
      created.db.prepare("UPDATE settings SET value = 'TRUE' WHERE key = 'inspection:battery:sms'").run();
      created.db.prepare("UPDATE settings SET value = '1' WHERE key = 'inspection:battery:sms_rank'").run();
      for (const [num, phone] of [[1, '01011112222'], [2, '01022223333']]) {
        const registered = await isolated.post('/api/admin/register/battery', {
          body: { num, phone }, cookie: chiefCookie,
        });
        assert.equal(registered.status, 201, await registered.clone().text());
      }

      const cancelled = await isolated.post('/api/admin/cancel/battery', {
        body: { num: 1 }, cookie: officialCookie,
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      await withFailureTimeout(failed, 'simulated SMS socket failure');
      await Promise.resolve();

      const rows = created.db.prepare(`
        SELECT action, level, detail FROM logs
        WHERE action IN ('sms.send', 'sms.timeout', 'sms.error')
        ORDER BY id
      `).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].action, 'sms.send');
      assert.equal(rows[0].level, 'warn');
      assert.deepEqual(JSON.parse(rows[0].detail), {
        team: {
          id: 2,
          year,
          number: 2,
          university: '카이스트',
          name: '팀B',
          active: true,
        },
        error: 'simulated SMS socket failure',
        code: 'SMS_SEND_FAILED',
        num: 2,
        type: 'battery',
      });

      for (const [num, phone] of [[1, '01011112222'], [2, '01022223333']]) {
        const registered = await isolated.post('/api/admin/register/report', {
          body: { num, phone }, cookie: chiefCookie,
        });
        assert.equal(registered.status, 201, await registered.clone().text());
      }
      const reportCancelled = await isolated.post('/api/admin/cancel/report', {
        body: { num: 1 }, cookie: officialCookie,
      });
      assert.equal(reportCancelled.status, 200, await reportCancelled.clone().text());
      assert.equal(smsAttempts, 1, 'the disabled report queue must not inherit battery SMS settings');
    } finally {
      for (const timer of created.timers || []) clearInterval(timer);
      await stopServer(started.server);
      created.db.close();
      cleanup(isolatedPath);
    }
  });
});
