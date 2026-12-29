import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthApp } from '../../auth/index.mjs';
import { makeAuthCookie, setupTestEnv, startTestApp } from '../helpers/test-utils.mjs';

setupTestEnv();

test('the last active admin survives deletion and demotion with a persisted warning', async t => {
  // A bootstrap admin would hit the protected-account guard first.
  const previous = process.env.ADMIN_EMAIL;
  delete process.env.ADMIN_EMAIL;
  t.after(() => { if (previous !== undefined) process.env.ADMIN_EMAIL = previous; });
  const { client, db, close } = await startTestApp(createAuthApp);
  t.after(close);
  const email = 'solo-admin@test.com';
  const cookie = makeAuthCookie({ email, name: 'Solo', role: 'admin' });
  const id = db.prepare("INSERT INTO users (email, role) VALUES (?, 'admin')").run(email).lastInsertRowid;

  for (const [action, reason, request] of [
    ['user.delete', 'last_admin', () => client.delete(`/api/users/${id}`, { cookie })],
    ['user.bulk_delete', 'last_admin', () => client.delete('/api/users/bulk', { cookie, body: { ids: [id] } })],
    ['user.update', 'last_admin_demote', () => client.patch(`/api/users/${id}`, { cookie, body: { role: 'student' } })],
  ]) {
    assert.equal((await request()).status, 400, action);
    assert.equal(db.prepare('SELECT role FROM users WHERE id = ? AND active = 1').get(id)?.role, 'admin');
    const log = db.prepare("SELECT detail FROM logs WHERE action = ? AND level = 'warn'").get(action);
    assert.equal(JSON.parse(log.detail).reason, reason);
  }
});
