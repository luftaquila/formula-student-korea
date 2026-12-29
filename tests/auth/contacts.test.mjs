import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startAuth, adminCookie, officialCookie, studentCookie } from './fixture.mjs';
import { useTestApp } from '../helpers/test-utils.mjs';

describe('Ops contacts', () => {
  const fixture = useTestApp(startAuth, { perTest: true });
  let officialUserId, secondOfficialUserId;

  beforeEach(() => {
    officialUserId = fixture.db.prepare(
      "INSERT INTO users (email, role, active) VALUES ('ops-first@test.com', 'official', 1)",
    ).run().lastInsertRowid;
    secondOfficialUserId = fixture.db.prepare(
      "INSERT INTO users (email, role, active) VALUES ('ops-order@test.com', 'official', 1)",
    ).run().lastInsertRowid;
  });

  function display(...users) {
    const add = fixture.db.prepare('INSERT INTO ops_display (user_id, sort_order, description) VALUES (?, ?, ?)');
    users.forEach((id, index) => add.run(id, index, '검차 총괄'));
  }

  it('GET /api/ops-contacts returns empty array initially', async () => {
    const res = await fixture.client.get('/api/ops-contacts', { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('GET /api/ops-contacts requires official role (401 without auth)', async () => {
    const res = await fixture.client.get('/api/ops-contacts');
    assert.equal(res.status, 401);
  });

  it('GET /api/ops-contacts rejected for student role (403)', async () => {
    const res = await fixture.client.get('/api/ops-contacts', { cookie: studentCookie });
    assert.equal(res.status, 403);
  });

  it('POST /api/ops-contacts adds user to display list', async () => {
    const res = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: officialUserId },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
  });

  it('POST /api/ops-contacts rejects missing user_id (400)', async () => {
    const res = await fixture.client.post('/api/ops-contacts', {
      body: {},
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/ops-contacts rejects student role user (400)', async () => {
    const student = fixture.db.prepare("SELECT id FROM users WHERE email = 'student@test.com'").get();
    const res = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: student.id },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/ops-contacts accepts an admin user', async () => {
    const admin = fixture.db.prepare("SELECT id FROM users WHERE email = 'admin@test.com'").get();
    const add = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: admin.id },
      cookie: adminCookie,
    });
    assert.equal(add.status, 201);

    const remove = await fixture.client.delete(`/api/ops-contacts/${admin.id}`, { cookie: adminCookie });
    assert.equal(remove.status, 200);
  });

  it('POST /api/ops-contacts rejects non-existent user (404)', async () => {
    const res = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: 99999 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });

  it('POST /api/ops-contacts requires admin role (403 for official)', async () => {
    const res = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: officialUserId },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('PATCH /api/ops-contacts/:userId updates and trims the description', async () => {
    display(officialUserId);
    const res = await fixture.client.patch(`/api/ops-contacts/${officialUserId}`, {
      body: { description: '  검차 총괄  ' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { description: '검차 총괄' });
  });

  it('PATCH /api/ops-contacts/:userId rejects a missing request body', async () => {
    display(officialUserId);
    const res = await fixture.client.patch(`/api/ops-contacts/${officialUserId}`, {
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PATCH /api/ops-contacts/:userId rejects descriptions longer than 30 characters', async () => {
    display(officialUserId);
    const res = await fixture.client.patch(`/api/ops-contacts/${officialUserId}`, {
      body: { description: 'a'.repeat(31) },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PATCH /api/ops-contacts/:userId requires admin role', async () => {
    display(officialUserId);
    const res = await fixture.client.patch(`/api/ops-contacts/${officialUserId}`, {
      body: { description: '검차 총괄' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('PATCH /api/ops-contacts/:userId returns 404 for a non-displayed user', async () => {
    const res = await fixture.client.patch('/api/ops-contacts/99999', {
      body: { description: '검차 총괄' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });

  it('GET /api/ops-contacts returns displayed users', async () => {
    display(officialUserId);
    const res = await fixture.client.get('/api/ops-contacts', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.length >= 1);
    const contact = data.find(c => c.id === officialUserId);
    assert.ok(contact);
    assert.ok(contact.email);
    assert.equal(contact.description, '검차 총괄');
    assert.equal(contact.sort_order, 0);
  });

  it('POST /api/ops-contacts appends new contacts to the display order', async () => {
    display(officialUserId);
    const add = await fixture.client.post('/api/ops-contacts', {
      body: { user_id: secondOfficialUserId },
      cookie: adminCookie,
    });
    assert.equal(add.status, 201);

    const res = await fixture.client.get('/api/ops-contacts', { cookie: adminCookie });
    const data = await res.json();
    assert.deepEqual(data.map((contact) => contact.id), [officialUserId, secondOfficialUserId]);
  });

  it('POST /api/ops-contacts/reorder updates the sidebar order', async () => {
    display(officialUserId, secondOfficialUserId);
    const res = await fixture.client.post('/api/ops-contacts/reorder', {
      body: { user_ids: [secondOfficialUserId, officialUserId] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const check = await fixture.client.get('/api/ops-contacts', { cookie: officialCookie });
    const data = await check.json();
    assert.deepEqual(data.map((contact) => contact.id), [secondOfficialUserId, officialUserId]);
  });

  it('POST /api/ops-contacts/reorder keeps inactive contacts out of the active order', async () => {
    display(officialUserId, secondOfficialUserId);
    const deactivate = await fixture.client.patch(`/api/users/${secondOfficialUserId}`, {
      body: { active: false },
      cookie: adminCookie,
    });
    assert.equal(deactivate.status, 200);

    const reorder = await fixture.client.post('/api/ops-contacts/reorder', {
      body: { user_ids: [officialUserId] },
      cookie: adminCookie,
    });
    assert.equal(reorder.status, 200);

    const reactivate = await fixture.client.patch(`/api/users/${secondOfficialUserId}`, {
      body: { active: true },
      cookie: adminCookie,
    });
    assert.equal(reactivate.status, 200);

    const check = await fixture.client.get('/api/ops-contacts', { cookie: adminCookie });
    const data = await check.json();
    assert.deepEqual(data.map((contact) => contact.id), [officialUserId, secondOfficialUserId]);
  });

  it('POST /api/ops-contacts/reorder requires every displayed contact exactly once', async () => {
    display(officialUserId, secondOfficialUserId);
    const missing = await fixture.client.post('/api/ops-contacts/reorder', {
      body: { user_ids: [officialUserId] },
      cookie: adminCookie,
    });
    assert.equal(missing.status, 400);

    const duplicate = await fixture.client.post('/api/ops-contacts/reorder', {
      body: { user_ids: [officialUserId, officialUserId] },
      cookie: adminCookie,
    });
    assert.equal(duplicate.status, 400);
  });

  it('POST /api/ops-contacts/reorder requires admin role', async () => {
    display(officialUserId, secondOfficialUserId);
    const res = await fixture.client.post('/api/ops-contacts/reorder', {
      body: { user_ids: [secondOfficialUserId, officialUserId] },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });

  it('DELETE /api/ops-contacts/:userId removes from display list', async () => {
    display(officialUserId, secondOfficialUserId);
    const res = await fixture.client.delete(`/api/ops-contacts/${officialUserId}`, { cookie: adminCookie });
    assert.equal(res.status, 200);

    const removeSecond = await fixture.client.delete(`/api/ops-contacts/${secondOfficialUserId}`, { cookie: adminCookie });
    assert.equal(removeSecond.status, 200);

    // Verify removal
    const check = await fixture.client.get('/api/ops-contacts', { cookie: adminCookie });
    const data = await check.json();
    assert.ok(!data.find(c => c.id === officialUserId));
    assert.ok(!data.find(c => c.id === secondOfficialUserId));
  });

  it('DELETE /api/ops-contacts/:userId returns 404 for non-displayed user', async () => {
    const res = await fixture.client.delete('/api/ops-contacts/99999', { cookie: adminCookie });
    assert.equal(res.status, 404);
  });

  it('DELETE /api/ops-contacts/:userId requires admin role (403 for official)', async () => {
    display(officialUserId);
    const res = await fixture.client.delete('/api/ops-contacts/1', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });
});
