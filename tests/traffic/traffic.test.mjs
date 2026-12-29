import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import {
  startTraffic,
  adminCookie,
  trafficOperatorCookie,
  trafficManagerCookie,
  unrelatedOfficialCookie,
} from './fixture.mjs';

const fixture = useTestApp(startTraffic, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

describe('GET /api/health', () => {
  it('returns 200 "ok"', async () => {
    const res = await client.get('/api/health');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text, 'ok');
  });
});

describe('GET /api/records (initial)', () => {
  it('returns array with no dynamic record tables initially', async () => {
    const res = await client.get('/api/records', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });
});

describe('GET /api/records/:name (non-existent)', () => {
  it('returns 404 for non-existent table', async () => {
    const res = await client.get(`/api/records/${encodeURIComponent('NoSuchTable')}`, { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});

describe('removed controller logs', () => {
  it('keeps historical controller data out of record files', async () => {
    db.prepare("INSERT INTO controller VALUES (?, ?)").run('2026-01-01T10:00:00Z', '$HI');
    try {
      const res = await client.get('/api/records', { cookie: adminCookie });
      assert.equal(res.status, 200);
      assert.ok(!(await res.json()).includes('controller'));
      assert.equal(db.prepare("SELECT data FROM controller").get().data, '$HI');
    } finally {
      db.exec("DELETE FROM controller");
    }
  });

  for (const method of ['get', 'post', 'delete']) {
    it(`returns 404 for ${method.toUpperCase()} /api/controllers`, async () => {
      const res = await client[method]('/api/controllers', {
        cookie: adminCookie,
        ...(method === 'post' ? { body: { timestamp: '2026-01-01T10:00:00Z', data: '$HI' } } : {}),
      });
      assert.equal(res.status, 404);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM controller").get().count, 0);
    });
  }
});

describe('GET /api/event-modes', () => {
  it('returns default modes, all enabled', async () => {
    const res = await client.get('/api/event-modes', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 4);
    const types = data.map(d => d.event_type);
    assert.ok(types.includes('가속'));
    assert.ok(types.includes('스키드패드'));
    assert.ok(types.includes('오토크로스'));
    assert.ok(types.includes('내구'));
    for (const mode of data) {
      assert.equal(mode.enabled, 1);
    }
  });
});

describe('PUT /api/event-modes/:type', () => {
  async function disableMode() {
    const res = await client.put(`/api/event-modes/${encodeURIComponent('가속')}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.event_type, '가속');
    assert.equal(data.enabled, 0);
  }

  it('toggles mode (enabled → disabled)', async () => {
    await disableMode();
  });

  it('toggles mode back (disabled → enabled)', async () => {
    await disableMode();
    const res = await client.put(`/api/event-modes/${encodeURIComponent('가속')}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.event_type, '가속');
    assert.equal(data.enabled, 1);
  });

  it('returns 404 for non-existent mode', async () => {
    const res = await client.put(`/api/event-modes/${encodeURIComponent('없는모드')}`, { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});

describe('Auth enforcement', () => {
  it('separates Traffic operation, management, unrelated grants, and audit access', async () => {
    assert.equal((await client.get('/api/records', { cookie: trafficOperatorCookie })).status, 200);
    assert.equal((await client.get('/api/records', { cookie: trafficManagerCookie })).status, 200);
    assert.equal((await client.get('/api/records', { cookie: unrelatedOfficialCookie })).status, 403);
    assert.equal((await client.put('/api/event-modes/not-found', { cookie: trafficOperatorCookie })).status, 403);
    assert.equal((await client.put('/api/event-modes/not-found', { cookie: trafficManagerCookie })).status, 404);
    assert.equal((await client.get('/api/logs', { cookie: trafficOperatorCookie })).status, 403);
  });

  it('POST /api/records without auth returns 401', async () => {
    const res = await client.post('/api/records', {
      body: {
        name: '가속 2차',
        data: {
          time: '2026-01-01T10:00:00',
          type: '가속',
          entry: { num: 1, univ: '서울대', team: '팀A' },
          result: 50000,
        },
      },
    });
    assert.equal(res.status, 401);
  });
});

describe('GET /api/time (shared clock)', () => {
  it('returns server epoch ms without auth', async () => {
    const res = await client.get('/api/time');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(typeof data.now, 'number');
    assert.ok(data.now > 1_700_000_000_000);
  });
});
