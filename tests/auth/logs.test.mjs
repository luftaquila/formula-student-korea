import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, stopServer } from '../helpers/test-utils.mjs';
import { createAuthApp } from '../../auth/index.mjs';
import { startAuth, adminCookie, officialCookie } from './fixture.mjs';

let fixture, client, db;

before(async () => {
  fixture = await startAuth();
  ({ client, db } = fixture);
});

after(() => fixture?.close());

describe('GET /api/logs', () => {
  it('returns the log for the requested user creation', async () => {
    const created = await client.post('/api/users', {
      cookie: adminCookie, body: { email: 'audit@test.com', role: 'student' },
    });
    assert.equal(created.status, 201);
    const res = await client.get('/api/logs', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.logs, 'should have logs array');
    assert.ok(Array.isArray(data.logs));
    assert.ok(data.logs.some(row => row.action === 'user.create'));
  });

  it('requires admin auth (401 without cookie)', async () => {
    const res = await client.get('/api/logs');
    assert.equal(res.status, 401);
  });

  it('requires admin role (403 for official)', async () => {
    const res = await client.get('/api/logs', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });
});

describe('GET /api/admin/logs', () => {
  before(() => {
    const insert = db.prepare("INSERT INTO logs (module, level, action) VALUES ('auth', 'info', ?)");
    for (let i = 0; i < 4; i++) insert.run('auth.cursor_' + i);
  });

  it('returns aggregated logs with service metadata', async () => {
    const res = await client.get('/api/admin/logs', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.logs, 'should have logs array');
    assert.ok(Array.isArray(data.logs));
    assert.ok(data.services, 'should have services array');
    assert.ok(data.services.includes('auth'));
    assert.ok(typeof data.total === 'number');
  });

  it('filters by service=auth', async () => {
    const res = await client.get('/api/admin/logs?service=auth', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.services.includes('auth'));
    assert.equal(data.services.length, 1);
  });

  it('supports limit and resumes via nextCursor without overlap', async () => {
    const page1 = await (await client.get('/api/admin/logs?service=auth&limit=2', { cookie: adminCookie })).json();
    assert.equal(page1.logs.length, 2);
    assert.ok(page1.nextCursor, 'page 1 should carry a nextCursor when more rows exist');

    const page2 = await (await client.get(
      `/api/admin/logs?service=auth&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { cookie: adminCookie },
    )).json();
    const ids1 = new Set(page1.logs.map(l => l.id));
    assert.ok(page2.logs.every(l => !ids1.has(l.id)), 'pages must not overlap');
    const key = (l) => `${l.timestamp},${String(l.id).padStart(12, '0')}`;
    assert.ok(key(page2.logs[0]) < key(page1.logs[page1.logs.length - 1]), 'page 2 keys must be strictly older');
  });

  it('rejects a malformed cursor with 400', async () => {
    const res = await client.get('/api/admin/logs?cursor=not-a-token', { cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('rejects a cursor made under different filters with 400', async () => {
    const page1 = await (await client.get('/api/admin/logs?service=auth&limit=2', { cookie: adminCookie })).json();
    assert.ok(page1.nextCursor);
    const res = await client.get(
      `/api/admin/logs?service=auth&level=warn&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { cookie: adminCookie },
    );
    assert.equal(res.status, 400);
  });

  it('each log entry has _service field', async () => {
    const res = await client.get('/api/admin/logs?service=auth', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.logs.length > 0);
    assert.ok(data.logs.every((log) => log._service === 'auth'));
  });

  it('requires admin auth (401 without cookie)', async () => {
    const res = await client.get('/api/admin/logs');
    assert.equal(res.status, 401);
  });

  it('walks 6 cursor pages past the old 2000-row fetch horizon without gaps or duplicates', async () => {
    // Seed enough auth logs that page 6 must still return rows (regression: the offset
    // scheme's per-service fetch cap emptied deep pages while total said otherwise).
    const insert = db.prepare(
      "INSERT INTO logs (timestamp, module, level, actor_email, action, target) VALUES (?, 'auth', 'info', 'seed@test.com', 'logs.pagination_seed', ?)",
    );
    const seed = db.transaction(() => {
      for (let i = 0; i < 620; i++) {
        insert.run(`2026-01-01T00:00:00.${String(1000 - (i % 1000)).padStart(4, '0')}Z`, `#${i}`);
      }
    });
    seed();

    const seen = new Set();
    let cursor = null;
    let lastPage = null;
    for (let p = 0; p < 6; p++) {
      const qs = `service=auth&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await client.get(`/api/admin/logs?${qs}`, { cookie: adminCookie });
      assert.equal(res.status, 200);
      lastPage = await res.json();
      for (const log of lastPage.logs) {
        assert.ok(!seen.has(log.id), `duplicate id ${log.id} across pages`);
        seen.add(log.id);
      }
      cursor = lastPage.nextCursor;
      if (p < 5) assert.ok(cursor, `page ${p + 1} should have a nextCursor`);
    }
    assert.ok(lastPage.logs.length > 0, 'page 6 must not be empty when >600 rows exist');
  });
});

describe('GET /api/admin/logs multi-service merge', () => {
  let stubServer, stubBehavior, merged;
  const previousServer = process.env.COMPETITION_SERVER;
  const stubRows = [];

  before(async () => {
    // 스텁 entry: before 커서를 존중하는 keyset 응답
    for (let i = 0; i < 5; i++) {
      stubRows.push({
        id: 100 + i,
        timestamp: `2026-02-01T00:00:0${i}.000Z`,
        level: 'info', action: `entry.stub_${i}`, actor_email: null, actor_name: null,
        actor_role: null, target: null, detail: null, ip: null,
      });
    }
    stubRows.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id - a.id);
    const http = await import('node:http');
    stubServer = http.createServer((req, res) => {
      if (stubBehavior.redirect) {
        if (req.url !== '/redirected') {
          res.writeHead(307, { Location: '/redirected' });
          return res.end();
        }
        stubBehavior.followed = true;
      }
      if (stubBehavior.fail) { res.writeHead(500); return res.end('boom'); }
      const url = new URL(req.url, 'http://x');
      const limit = Number(url.searchParams.get('limit')) || 100;
      const before = url.searchParams.get('before');
      let rows = stubRows;
      if (before) {
        const idx = before.lastIndexOf(',');
        const [ts, id] = [before.slice(0, idx), Number(before.slice(idx + 1))];
        rows = rows.filter(r => r.timestamp < ts || (r.timestamp === ts && r.id < id));
      }
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        logs: page, total: stubRows.length, service: 'entry',
        nextCursor: page.length === limit && last ? `${last.timestamp},${last.id}` : null,
        hasMore: page.length === limit,
      }));
    });
    await new Promise((r) => stubServer.listen(0, r));
    process.env.COMPETITION_SERVER = `http://localhost:${stubServer.address().port}`;
  });

  beforeEach(async () => {
    stubBehavior = {};
    merged = await startTestApp(createAuthApp);
    // auth 쪽에도 스텁과 교차하는 타임스탬프의 로그를 심는다
    const insert = merged.db.prepare(
      "INSERT INTO logs (timestamp, module, level, action) VALUES (?, 'auth', 'info', ?)",
    );
    for (let i = 0; i < 5; i++) {
      insert.run(`2026-02-01T00:00:0${i}.500Z`, `auth.stub_${i}`);
    }
  });

  afterEach(() => merged?.close());

  after(async () => {
    if (previousServer === undefined) delete process.env.COMPETITION_SERVER;
    else process.env.COMPETITION_SERVER = previousServer;
    if (stubServer) await stopServer(stubServer);
  });

  it('ignores per-service pagination controls that could overwrite the aggregate cursor', async () => {
    const path = '/api/admin/logs?service=entry&limit=2&offset=3&before=2099-01-01T00:00:00.000Z,1';
    const first = await (await merged.client.get(path, { cookie: adminCookie })).json();
    assert.deepEqual(first.logs.map(row => row.id), [104, 103]);
    const second = await (await merged.client.get(`${path}&cursor=${first.nextCursor}`, { cookie: adminCookie })).json();
    assert.deepEqual(second.logs.map(row => row.id), [102, 101]);
  });

  it('rejects malformed or repeated opaque cursors without replaying a page', async () => {
    const path = '/api/admin/logs?service=entry&limit=2';
    const { nextCursor } = await (await merged.client.get(path, { cookie: adminCookie })).json();
    assert.ok(nextCursor);
    for (const invalid of [nextCursor + '!', nextCursor + '&cursor=' + nextCursor]) {
      const res = await merged.client.get(`${path}&cursor=${invalid}`, { cookie: adminCookie });
      assert.equal(res.status, 400);
    }
  });

  it('interleaves services in (timestamp,id) descending order and resumes per-service cursors', async () => {
    const page1 = await (await merged.client.get('/api/admin/logs?service=auth,entry&limit=4', { cookie: adminCookie })).json();
    assert.equal(page1.logs.length, 4);
    // 병합 정렬 검증
    for (let i = 1; i < page1.logs.length; i++) {
      const a = page1.logs[i - 1], b = page1.logs[i];
      assert.ok(a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.id >= b.id), 'descending merge order');
    }
    assert.ok(page1.logs.some(l => l._service === 'entry'), 'page 1 contains entry rows');
    assert.ok(page1.logs.some(l => l._service === 'auth'), 'page 1 contains auth rows');
    assert.ok(page1.nextCursor);

    const page2 = await (await merged.client.get(
      `/api/admin/logs?service=auth,entry&limit=4&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { cookie: adminCookie },
    )).json();
    const keys1 = new Set(page1.logs.map(l => `${l._service}:${l.id}`));
    assert.ok(page2.logs.every(l => !keys1.has(`${l._service}:${l.id}`)), 'no duplicates across pages');
    assert.ok(page2.logs.length > 0);
  });

  it('keeps the last consumed position of a failed service for recovery', async () => {
    const page = async cursor => {
      const qs = new URLSearchParams({ service: "auth,entry", limit: "2", ...(cursor ? { cursor } : {}) });
      const res = await merged.client.get("/api/admin/logs?" + qs, { cookie: adminCookie });
      assert.equal(res.status, 200);
      return res.json();
    };
    const first = await page();
    const consumed = first.logs.filter(row => row._service === "entry");
    assert.ok(consumed.length > 0);
    stubBehavior.fail = true;
    let failed;
    try {
      failed = await page(first.nextCursor);
      assert.ok(failed.logs.every(row => row._service === "auth"));
    } finally {
      stubBehavior.fail = false;
    }
    assert.ok(failed.nextCursor);
    const resumed = await page(failed.nextCursor);
    const nextEntry = resumed.logs.find(row => row._service === "entry");
    assert.equal(nextEntry.id, stubRows[consumed.length].id);
    const token = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString());
    token.c.entry = "missing-id";
    const malformed = Buffer.from(JSON.stringify(token)).toString("base64url");
    const res = await merged.client.get("/api/admin/logs?service=auth,entry&cursor=" + malformed, { cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('keeps internal log credentials on the configured endpoint during a redirect', async () => {
    stubBehavior.redirect = true;
    const res = await merged.client.get('/api/admin/logs?service=auth,entry&limit=4', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(!stubBehavior.followed);
    assert.deepEqual(data.logs.map(log => log._service), Array(4).fill('auth'));
  });

  it('a failing service degrades gracefully: auth rows still return', async () => {
    stubBehavior.fail = true;
    try {
      const res = await merged.client.get('/api/admin/logs?service=auth,entry&limit=4', { cookie: adminCookie });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.logs.length > 0);
      assert.ok(data.logs.every(l => l._service === 'auth'), 'only auth rows when entry is down');
    } finally {
      stubBehavior.fail = false;
    }
  });
});
