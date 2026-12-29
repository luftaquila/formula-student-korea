import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { INSPECTIONS } from '../../competition/modules/queue/index.mjs';
import { startQueue, boothOccupancy, registerTeam, officialCookie, chiefCookie } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

describe('POST /api/admin/register/:type', () => {
  const fixture = useTestApp(startQueue, { perTest: true });
  it('registers entry to queue', async () => {
    const res = await fixture.client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    // Verify queue
    const queue = await fixture.client.get('/api/admin/inspection/battery', { cookie: officialCookie });
    const data = await queue.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].num, 1);
  });

  it('rejects duplicate registration', async () => {
    await registerTeam(fixture.client, 1, 'battery');
    const res = await fixture.client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('allows report + other inspection simultaneously', async () => {
    await registerTeam(fixture.client, 1, 'battery');
    const res = await fixture.client.post('/api/admin/register/report', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const inspections = fixture.db.prepare(
      'SELECT inspection FROM current_inspection WHERE num = ? ORDER BY inspection'
    ).all(1).map(row => row.inspection);
    assert.deepEqual(inspections, ['battery', 'report']);
  });

  it('allows battery + chassis simultaneously', async () => {
    await registerTeam(fixture.client, 1, 'battery', 'report');
    const res = await fixture.client.post('/api/admin/register/chassis', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const inspections = fixture.db.prepare(
      'SELECT inspection FROM current_inspection WHERE num = ? ORDER BY inspection'
    ).all(1).map(row => row.inspection);
    assert.deepEqual(inspections, ['battery', 'chassis', 'report']);
  });

  it('rejects other incompatible combinations', async () => {
    await registerTeam(fixture.client, 1, 'battery', 'report', 'chassis');
    // Entry 1 has battery + report + chassis, try to add electric
    const res = await fixture.client.post('/api/admin/register/electric', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects inactive inspection', async () => {
    // Deactivate rain
    await fixture.client.patch('/api/admin/inspection/rain', {
      body: { active: false },
      cookie: chiefCookie,
    });
    const res = await fixture.client.post('/api/admin/register/rain', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
    // Re-activate
    await fixture.client.patch('/api/admin/inspection/rain', {
      body: { active: true },
      cookie: chiefCookie,
    });
  });

  it('rejects non-existent entry', async () => {
    const res = await fixture.client.post('/api/admin/register/battery', {
      body: { num: 999, phone: '01099999999' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('applies cancel penalty (register after cancel)', async () => {
    // Register entry 2 to electric
    await fixture.client.post('/api/admin/register/electric', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    // Cancel it (applies penalty)
    await fixture.client.post('/api/admin/cancel/electric', {
      body: { num: 2 },
      cookie: officialCookie,
    });
    // Try to re-register immediately - should be 403 (penalty)
    const res = await fixture.client.post('/api/admin/register/electric', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 403);
    // Clean up penalty for future tests
    fixture.db.prepare("DELETE FROM cancel_penalty WHERE num = 2").run();
  });
});

describe('Priority management', () => {
  const fixture = useTestApp(startQueue, { perTest: true });
  it('GET /api/admin/priority/:type returns empty initially', async () => {
    const res = await fixture.client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  async function setPriority(num, priority) {
    const res = await fixture.client.post('/api/admin/priority/battery', {
      body: { num, priority },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
  }

  it('POST /api/admin/priority/:type sets priority', async () => {
    await setPriority(1, 1);
    const list = await fixture.client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].num, 1);
    assert.equal(data[0].priority, 1);
  });

  it('DELETE /api/admin/priority/:type removes priority', async () => {
    await setPriority(1, 1);
    const res = await fixture.client.delete('/api/admin/priority/battery', {
      body: { num: 1 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const list = await fixture.client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 0);
  });

  it('DELETE /api/admin/priority/:type/all clears all priorities', async () => {
    await setPriority(1, 1);
    await setPriority(2, 2);
    const res = await fixture.client.delete('/api/admin/priority/battery/all', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const list = await fixture.client.get('/api/admin/priority/battery', { cookie: chiefCookie });
    const data = await list.json();
    assert.equal(data.length, 0);
  });
});

describe('PUT /api/admin/inspection/:type/ignore', () => {
  const fixture = useTestApp(startQueue);
  it('sets ignore_priority', async () => {
    const res = await fixture.client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_priority', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const all = await fixture.client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const battery = data.find(d => d.type === 'battery');
    assert.equal(battery.ignore_priority, 1);
    // Reset
    await fixture.client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_priority', value: false },
      cookie: chiefCookie,
    });
  });

  it('sets ignore_reinspection', async () => {
    const res = await fixture.client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_reinspection', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);
    const all = await fixture.client.get('/api/admin/all', { cookie: officialCookie });
    const data = await all.json();
    const battery = data.find(d => d.type === 'battery');
    assert.equal(battery.ignore_reinspection, 1);
    // Reset
    await fixture.client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'ignore_reinspection', value: false },
      cookie: chiefCookie,
    });
  });

  it('rejects invalid field', async () => {
    const res = await fixture.client.put('/api/admin/inspection/battery/ignore', {
      body: { field: 'invalid_field', value: true },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('Queue sorting', () => {
  const fixture = useTestApp(startQueue);
  // Clean up remaining state from previous tests
  before(async () => {
    // Clean up: cancel all entries in all queues, reset penalties
    for (const type of Object.keys(INSPECTIONS)) {
      const queue = fixture.db.prepare("SELECT num FROM inspection_queue WHERE inspection = ?").all(type);
      for (const entry of queue) {
        await fixture.client.post(`/api/admin/cancel/${type}`, {
          body: { num: entry.num },
          cookie: officialCookie,
        });
      }
    }
    fixture.db.prepare("DELETE FROM cancel_penalty").run();
    fixture.db.prepare("DELETE FROM current_inspection").run();
    // Keep history for entry 2 (it has inspection_history from booth exit)
    // Entry 1's history was cleared in the DELETE /api/admin/history test
  });

  it('sorts queue: first inspection > reinspection, higher priority > lower, FIFO', async () => {
    fixture.db.prepare(`
      INSERT OR IGNORE INTO inspection_history (num, inspection, timestamp, year)
      VALUES (2, 'battery', 500, ?)
    `).run(CURRENT_YEAR);

    // Register entry 2 first (reinspection because of history)
    await fixture.client.post('/api/admin/register/battery', {
      body: { num: 2, phone: '01098765432' },
      cookie: chiefCookie,
    });

    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, 'battery', 2, CURRENT_YEAR);

    // Register entry 3 (first inspection)
    await fixture.client.post('/api/admin/register/battery', {
      body: { num: 3, phone: '01011112222' },
      cookie: chiefCookie,
    });

    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, 'battery', 3, CURRENT_YEAR);

    // Register entry 1 (first inspection, registered after entry 3)
    await fixture.client.post('/api/admin/register/battery', {
      body: { num: 1, phone: '01012345678' },
      cookie: chiefCookie,
    });
    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(3_000, 'battery', 1, CURRENT_YEAR);

    // Set priority: entry 1 = priority 2, entry 3 = priority 1
    await fixture.client.post('/api/admin/priority/battery', {
      body: { num: 1, priority: 2 },
      cookie: chiefCookie,
    });
    await fixture.client.post('/api/admin/priority/battery', {
      body: { num: 3, priority: 1 },
      cookie: chiefCookie,
    });

    // Expected order:
    // 1. First inspections sorted by priority then FIFO:
    //    - Entry 3 (first inspection, priority 1)
    //    - Entry 1 (first inspection, priority 2)
    // 2. Reinspections sorted by priority then FIFO:
    //    - Entry 2 (reinspection, priority 999/default)
    const queue = await fixture.client.get('/api/admin/inspection/battery', { cookie: officialCookie });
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

    const publicResponse = await fixture.client.get('/api/public/queues');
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

    const ownState = await (await fixture.client.get('/api/state/2')).json();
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

describe('Queue sorting with ignore flags', () => {
  const fixture = useTestApp(startQueue);
  // Use a different inspection type than the main sorting test to avoid interference
  const testType = 'noise';

  before(async () => {
    // Clear ALL state: booths, queues, current, penalties
    for (const type of Object.keys(INSPECTIONS)) {
      // Clear booths first
      const booths = fixture.db.prepare("SELECT booth_num, occupied_by FROM booth WHERE inspection = ?").all(type);
      for (const b of booths) {
        if (b.occupied_by !== null) {
          fixture.db.prepare("UPDATE booth SET occupied_by = NULL, entered_at = NULL WHERE inspection = ? AND booth_num = ?").run(type, b.booth_num);
        }
      }
      // Clear queue tables
      fixture.db.prepare("DELETE FROM inspection_queue WHERE inspection = ?").run(type);
    }
    fixture.db.prepare("DELETE FROM cancel_penalty").run();
    fixture.db.prepare("DELETE FROM current_inspection").run();

    // Ensure the inspection type is active
    await fixture.client.patch(`/api/admin/inspection/${testType}`, {
      cookie: chiefCookie,
      body: { active: true },
    });
    // Reset ignore flags
    await fixture.client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: false },
    });
    await fixture.client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_reinspection', value: false },
    });
    fixture.db.prepare(`DELETE FROM team_priority WHERE inspection = ?`).run(testType);
    fixture.db.prepare(`DELETE FROM inspection_history WHERE inspection = ?`).run(testType);
  });

  it('ignore_priority makes priority not affect order', async () => {
    // Register entry 1 (no priority = default 999)
    await fixture.client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });

    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, testType, 1, CURRENT_YEAR);

    // Register entry 2 with high priority
    await fixture.client.post(`/api/admin/priority/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, priority: 1 },
    });
    await fixture.client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, phone: '01022222222' },
    });
    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, testType, 2, CURRENT_YEAR);

    // Default: entry 2 (priority 1) should be before entry 1 (priority 999)
    let queue = await fixture.client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    let data = await queue.json();
    assert.equal(data[0].num, 2, 'higher priority should be first by default');

    // Enable ignore_priority
    await fixture.client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: true },
    });

    // Now should be FIFO: entry 1 first (registered first)
    queue = await fixture.client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    data = await queue.json();
    assert.equal(data[0].num, 1, 'with ignore_priority, FIFO should determine order');

    // Cleanup
    await fixture.client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 1 } });
    await fixture.client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 2 } });
    fixture.db.prepare(`DELETE FROM cancel_penalty WHERE inspection = ?`).run(testType);
    fixture.db.prepare(`DELETE FROM team_priority WHERE inspection = ?`).run(testType);
    await fixture.client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_priority', value: false },
    });
  });

  it('ignore_reinspection makes reinspection status not affect order', async () => {
    // Create reinspection history for entry 1
    // First do a full cycle: register -> enter booth -> exit booth (records history)
    await fixture.client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });
    await fixture.client.post(`/api/admin/booths/${testType}/1/enter`, {
      cookie: officialCookie,
      body: { num: 1 },
    });
    const exit = await fixture.client.post(`/api/admin/booths/${testType}/1/exit`, {
      cookie: officialCookie, body: boothOccupancy(fixture.db, testType),
    });
    assert.equal(exit.status, 200);

    // Now register both: entry 1 is reinspection, entry 2 is first
    await fixture.client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 1, phone: '01011111111' },
    });

    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(1_000, testType, 1, CURRENT_YEAR);

    await fixture.client.post(`/api/admin/register/${testType}`, {
      cookie: chiefCookie,
      body: { num: 2, phone: '01022222222' },
    });
    fixture.db.prepare("UPDATE inspection_queue SET timestamp = ? WHERE inspection = ? AND num = ? AND year = ?")
      .run(2_000, testType, 2, CURRENT_YEAR);

    // Default: entry 2 (first inspection) should be before entry 1 (reinspection)
    let queue = await fixture.client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    let data = await queue.json();
    assert.equal(data[0].num, 2, 'first inspection should come before reinspection by default');

    // Enable ignore_reinspection
    await fixture.client.put(`/api/admin/inspection/${testType}/ignore`, {
      cookie: chiefCookie,
      body: { field: 'ignore_reinspection', value: true },
    });

    // Now should be FIFO: entry 1 first (registered first)
    queue = await fixture.client.get(`/api/admin/inspection/${testType}`, { cookie: officialCookie });
    data = await queue.json();
    assert.equal(data[0].num, 1, 'with ignore_reinspection, FIFO should determine order');

    // Cleanup
    await fixture.client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 1 } });
    await fixture.client.post(`/api/admin/cancel/${testType}`, { cookie: officialCookie, body: { num: 2 } });
    fixture.db.prepare(`DELETE FROM cancel_penalty WHERE inspection = ?`).run(testType);
  });
});
