import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_INTERNAL_SECRET } from '../helpers/test-utils.mjs';
import { startAuth, adminCookie, officialCookie } from './fixture.mjs';

let fixture, client, db;

before(async () => {
  fixture = await startAuth();
  ({ client, db } = fixture);
});

after(() => fixture?.close());

describe('GET /api/health', () => {
  it('returns 200 "ok"', async () => {
    const res = await client.get('/api/health');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text, 'ok');
  });

});

describe('GET /api/users', () => {
  it('returns array with bootstrapped admin', async () => {
    const res = await client.get('/api/users', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const users = await res.json();
    assert.ok(Array.isArray(users));
    const admin = users.find(u => u.email === 'admin@test.com');
    assert.ok(admin, 'bootstrapped admin should exist');
    assert.equal(admin.role, 'admin');
    assert.equal(admin.protected, true);
  });

  it('requires admin auth (401 without cookie)', async () => {
    const res = await client.get('/api/users');
    assert.equal(res.status, 401);
  });

  it('rejects non-admin roles (403)', async () => {
    const res = await client.get('/api/users', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });
});

describe('POST /api/users', () => {
  it('rejects the retired master role', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'master@test.com', role: 'master' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects the retired staff role', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'staff@test.com', role: 'staff' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('creates a user with valid email and role', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'new@example.com', role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.email, 'new@example.com');
    assert.equal(data.role, 'student');
    assert.ok(data.id);
  });

  it('rejects missing email (400)', async () => {
    const res = await client.post('/api/users', {
      body: { role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects empty email (400)', async () => {
    const res = await client.post('/api/users', {
      body: { email: '  ', role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid email format (400)', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'not-an-email', role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid role (400)', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'valid@example.com', role: 'superuser' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects duplicate email (400)', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'student@test.com', role: 'official' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('trims and lowercases email', async () => {
    const res = await client.post('/api/users', {
      body: { email: '  Trimmed@Example.COM  ', role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.email, 'trimmed@example.com');
  });

  it('requires admin auth (401 without cookie)', async () => {
    const res = await client.post('/api/users', {
      body: { email: 'noauth@example.com', role: 'student' },
    });
    assert.equal(res.status, 401);
  });
});

describe('POST /api/users/bulk', () => {
  it('adds multiple users and skips duplicates', async () => {
    db.prepare("INSERT INTO users (email, role) VALUES ('existing@example.com', 'student')").run();
    const res = await client.post('/api/users/bulk', {
      body: {
        users: [
          { email: 'bulk1@example.com', role: 'student' },
          { email: 'bulk2@example.com', role: 'official', realname: 'test realname' },
          { email: 'existing@example.com', role: 'student' },
        ],
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.added, 2);
    assert.equal(data.skipped, 1);
  });

  it('rejects empty users array (400)', async () => {
    const res = await client.post('/api/users/bulk', {
      body: { users: [] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects non-array users (400)', async () => {
    const res = await client.post('/api/users/bulk', {
      body: { users: 'not-array' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('reports errors for rows without email', async () => {
    const res = await client.post('/api/users/bulk', {
      body: {
        users: [
          { role: 'student' }, // no email
          { email: 'bulk3@example.com', role: 'student' },
        ],
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.added, 1);
    assert.ok(data.errors.length > 0, 'should have errors for missing email');
  });

  it('defaults to student role for invalid role and reports error', async () => {
    const res = await client.post('/api/users/bulk', {
      body: {
        users: [
          { email: 'bulk4@example.com', role: 'superuser' },
        ],
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.added, 1);
    assert.ok(data.errors.length > 0, 'should report invalid role error');

    // Verify it was actually created as student
    const user = db.prepare("SELECT role FROM users WHERE email = 'bulk4@example.com'").get();
    assert.equal(user.role, 'student');
  });

  // 행별 거절 사유는 예전엔 응답으로만 반환되고 버려졌다 — 감사 로그에도 남아야 한다.
  it('logs user.bulk_create at info level with per-row reject reasons', async () => {
    const res = await client.post('/api/users/bulk', {
      body: {
        users: [
          { email: 'bulklog1@example.com', role: 'student' },
          { role: 'student' },                                  // missing email
          { email: 'not-an-email', role: 'student' },           // bad format
          { email: 'bulklog2@example.com', role: 'superuser' }, // unknown role → student
        ],
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const row = db.prepare(
      "SELECT level, detail FROM logs WHERE action = 'user.bulk_create' ORDER BY id DESC LIMIT 1",
    ).get();
    assert.ok(row, 'the bulk create must be logged');
    assert.equal(row.level, 'info');
    const detail = JSON.parse(row.detail);
    assert.ok(Array.isArray(detail.errors), 'detail carries the reject reasons');
    assert.equal(detail.errors.length, 3);
    assert.ok(detail.errors.some((e) => e.reason.includes('이메일 없음')));
    assert.ok(detail.errors.some((e) => e.reason.includes('올바르지 않은 이메일 형식')));
    assert.ok(detail.errors.some((e) => e.email === 'bulklog2@example.com' && e.reason.includes('알 수 없는 역할')));
    assert.ok(detail.added.includes('bulklog1@example.com'));
  });
});

describe('PATCH /api/users/:id', () => {
  let testUserId;

  before(() => {
    testUserId = db.prepare("INSERT INTO users (email, role) VALUES ('patch@example.com', 'student')")
      .run().lastInsertRowid;
  });

  it('changes role', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { role: 'official' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const user = db.prepare('SELECT role FROM users WHERE id = ?').get(testUserId);
    assert.equal(user.role, 'official');
  });

  it('changes realname', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { realname: 'updated realname' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const user = db.prepare('SELECT realname FROM users WHERE id = ?').get(testUserId);
    assert.equal(user.realname, 'updated realname');
  });

  it('changes phone', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { phone: '010-1234-5678' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const user = db.prepare('SELECT phone FROM users WHERE id = ?').get(testUserId);
    assert.equal(user.phone, '010-1234-5678');
  });

  it('changes active status', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { active: false },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const user = db.prepare('SELECT active FROM users WHERE id = ?').get(testUserId);
    assert.equal(user.active, 0);

    // Restore active
    await client.patch(`/api/users/${testUserId}`, {
      body: { active: true },
      cookie: adminCookie,
    });
  });

  it('handles complex update (role + realname)', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { role: 'student', realname: 'reassigned' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const user = db.prepare('SELECT role, realname FROM users WHERE id = ?').get(testUserId);
    assert.equal(user.role, 'student');
    assert.equal(user.realname, 'reassigned');
  });

  it('rejects invalid role (400)', async () => {
    const res = await client.patch(`/api/users/${testUserId}`, {
      body: { role: 'superuser' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('protects ADMIN_EMAIL role change', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.patch(`/api/users/${admin.id}`, {
      body: { role: 'official' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('protects last admin demotion', async () => {
    // admin@test.com is the only admin; demoting it should fail
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.patch(`/api/users/${admin.id}`, {
      body: { role: 'student' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('protects ADMIN_EMAIL deactivation', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.patch(`/api/users/${admin.id}`, {
      body: { active: false },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('returns 404 for non-existent user', async () => {
    const res = await client.patch('/api/users/99999', {
      body: { realname: 'nope' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });
});

describe('DELETE /api/users/:id', () => {
  it('deletes a user', async () => {
    // Create a disposable user
    const createRes = await client.post('/api/users', {
      body: { email: 'disposable@example.com', role: 'student' },
      cookie: adminCookie,
    });
    const { id } = await createRes.json();

    const res = await client.delete(`/api/users/${id}`, { cookie: adminCookie });
    assert.equal(res.status, 200);

    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
    assert.equal(user, undefined);
  });

  it('protects ADMIN_EMAIL from deletion', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.delete(`/api/users/${admin.id}`, { cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('protects last admin from deletion', async () => {
    // admin@test.com is the only admin
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.delete(`/api/users/${admin.id}`, { cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('returns 404 for non-existent user', async () => {
    const res = await client.delete('/api/users/99999', { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});

describe('PATCH /api/users/bulk', () => {
  let bulkIds;

  before(() => {
    const insert = db.prepare("INSERT INTO users (email, role) VALUES (?, ?)");
    bulkIds = [
      insert.run('status1@example.com', 'student').lastInsertRowid,
      insert.run('status2@example.com', 'official').lastInsertRowid,
    ];
  });

  it('bulk deactivates users', async () => {
    const res = await client.patch('/api/users/bulk', {
      body: { ids: bulkIds, active: false },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.updated, bulkIds.length);

    // Verify
    for (const id of bulkIds) {
      const user = db.prepare('SELECT active FROM users WHERE id = ?').get(id);
      assert.equal(user.active, 0);
    }
  });

  it('bulk activates users', async () => {
    const res = await client.patch('/api/users/bulk', {
      body: { ids: bulkIds, active: true },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.updated, bulkIds.length);
  });

  it('protects ADMIN_EMAIL from bulk deactivation', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.patch('/api/users/bulk', {
      body: { ids: [admin.id], active: false },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects empty ids (400)', async () => {
    const res = await client.patch('/api/users/bulk', {
      body: { ids: [], active: true },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects missing active value (400)', async () => {
    const res = await client.patch('/api/users/bulk', {
      body: { ids: bulkIds },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid ids (400)', async () => {
    const res = await client.patch('/api/users/bulk', {
      body: { ids: [1, 'abc'], active: true },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('DELETE /api/users/bulk', () => {
  it('bulk deletes users', async () => {
    // Create disposable users
    const ids = [];
    for (const email of ['bulkdel1@example.com', 'bulkdel2@example.com']) {
      const res = await client.post('/api/users', {
        body: { email, role: 'student' },
        cookie: adminCookie,
      });
      const data = await res.json();
      ids.push(data.id);
    }

    const res = await client.delete('/api/users/bulk', {
      body: { ids },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.deleted, 2);
  });

  it('protects ADMIN_EMAIL from bulk deletion', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.delete('/api/users/bulk', {
      body: { ids: [admin.id] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('protects last admin from bulk deletion', async () => {
    const admin = db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const res = await client.delete('/api/users/bulk', {
      body: { ids: [admin.id] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects empty ids (400)', async () => {
    const res = await client.delete('/api/users/bulk', {
      body: { ids: [] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects invalid ids (400)', async () => {
    const res = await client.delete('/api/users/bulk', {
      body: { ids: ['abc'] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('GET /api/users/exists/:email', () => {
  it('returns 200 for existing active user', async () => {
    const res = await client.get('/api/users/exists/admin@test.com', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 200);
  });

  it('returns 404 for non-existent user', async () => {
    const res = await client.get('/api/users/exists/nonexistent@example.com', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 404);
  });

  it('returns 404 for inactive user', async () => {
    // Create and deactivate a user
    db.prepare("INSERT OR IGNORE INTO users (email, role, active) VALUES ('inactive@test.com', 'student', 0)").run();
    const res = await client.get('/api/users/exists/inactive@test.com', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 404);
  });

  it('requires admin auth (401 without credentials)', async () => {
    const res = await client.get('/api/users/exists/admin@test.com');
    assert.equal(res.status, 401);
  });
});

describe('GET /api/users/role/:email', () => {
  it('is gone: the path falls under the admin-only /api/users gate, so the internal principal is refused', async () => {
    const res = await client.get('/api/users/role/admin@test.com', {
      headers: { 'X-Internal-Service': TEST_INTERNAL_SECRET },
    });
    assert.equal(res.status, 403);
  });
});
