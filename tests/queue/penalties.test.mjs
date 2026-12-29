import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startQueue,
  registerTeam,
  studentCookie,
  officialCookie,
  chiefCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

const fixture = useTestApp(startQueue, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

describe('POST /api/admin/cancel/:type', () => {
  beforeEach(() => registerTeam(client, 1, 'battery', 'report', 'chassis'));

  async function cancelReport() {
    // Cancel entry 1 from report queue
    const res = await client.post('/api/admin/cancel/report', {
      body: { num: 1 },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
  }

  it('cancels entry from queue', async () => {
    await cancelReport();
    const queue = await client.get('/api/admin/inspection/report', { cookie: officialCookie });
    const data = await queue.json();
    assert.ok(!data.some(d => d.num === 1));
  });

  it('applies penalty on cancel', async () => {
    await cancelReport();
    // Entry 1 should have cancel penalty on report now
    const penalty = db.prepare("SELECT * FROM cancel_penalty WHERE num = 1 AND inspection = 'report'").get();
    assert.ok(penalty);
    assert.ok(penalty.until > Date.now());
    assert.equal(penalty.phone, '01012345678');
    const originalRegister = db.prepare("SELECT timestamp FROM queue_log WHERE num = 1 AND inspection = 'report' AND event = 'register' ORDER BY id DESC").get();
    assert.equal(penalty.queue_timestamp, originalRegister.timestamp);
  });

  it('handles current inspection state', async () => {
    await cancelReport();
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

describe('Active cancel penalty management', () => {
  it('requires official permission', async () => {
    const unauthenticated = await client.get('/api/admin/penalties');
    assert.equal(unauthenticated.status, 401);

    const student = await client.get('/api/admin/penalties', { cookie: studentCookie });
    assert.equal(student.status, 403);
  });

  function seedPenalties() {
    const year = CURRENT_YEAR;
    const now = Date.now();
    db.prepare(`
      INSERT INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(2, 'battery', year, now + 600000, '01098765432', now - 60000);
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)').run(3, 'electric', year, now - 1000);
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)').run(1, 'report', year - 1, now + 600000);

    return now;
  }

  it('GET /api/admin/penalties returns only active penalties for the current year', async () => {
    const now = seedPenalties();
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
    seedPenalties();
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
  });

  it('does not restore a legacy penalty without original queue data', async () => {
    const year = CURRENT_YEAR;
    db.prepare('INSERT INTO cancel_penalty (num, inspection, year, until) VALUES (?, ?, ?, ?)')
      .run(3, 'noise', year, Date.now() + 600000);

    const restore = await client.post('/api/admin/penalties/noise/3/restore', { cookie: officialCookie });
    assert.equal(restore.status, 409);
    assert.equal(await restore.text(), '취소 당시 대기열 정보가 없어 원래 순번으로 복구할 수 없습니다.');
    assert.ok(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'noise' AND num = 3 AND year = ?").get(year));
  });

  it('keeps the penalty when its inspection is inactive', async () => {
    const year = CURRENT_YEAR;
    db.prepare(`
      INSERT INTO cancel_penalty (num, inspection, year, until, phone, queue_timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(3, 'rain', year, Date.now() + 600000, '01033334444', Date.now() - 60000);
    db.prepare("UPDATE inspection SET active = 0 WHERE type = 'rain'").run();

    const restore = await client.post('/api/admin/penalties/rain/3/restore', { cookie: officialCookie });
    assert.equal(restore.status, 400);
    assert.equal(await restore.text(), '대기열이 비활성화 상태입니다.');
    assert.ok(db.prepare("SELECT 1 FROM cancel_penalty WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year));
    assert.equal(db.prepare("SELECT 1 FROM inspection_queue WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year), undefined);
    assert.equal(db.prepare("SELECT 1 FROM current_inspection WHERE inspection = 'rain' AND num = 3 AND year = ?").get(year), undefined);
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
  });
});
