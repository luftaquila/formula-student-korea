import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { interceptPrepare } from '../helpers/test-utils.mjs';
import {
  startQueue,
  SMS_CONFIG,
  withFailureTimeout,
  TEST_TEAMS,
  teamStore,
  officialCookie,
  chiefCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

let fixture, client, db;

before(async () => {
  fixture = await startQueue();
  ({ client, db } = fixture);
});

after(() => fixture?.close());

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
  it('returns controlled audited failures for cancel, priority delete, and booth entry lookups', async (t) => {
    const { db: rawDb, client: isolated, close } = await startQueue();
    t.after(close);
    let failingLookup = null;
    interceptPrepare(t, rawDb, sql => {
      if (failingLookup && sql.includes(failingLookup)) {
        throw new Error(`injected queue preflight failure: ${failingLookup}`);
      }
    });

    failingLookup = "FROM settings WHERE key IN";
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

    failingLookup = "FROM settings WHERE key IN";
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

  it('logs socket failures under the unified sms.send action', async (t) => {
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
    const app = await startQueue({ smsConfig: SMS_CONFIG, smsRequest });
    t.after(app.close);
    const isolated = app.client;

    app.db.prepare("UPDATE settings SET value = 'TRUE' WHERE key = 'inspection:battery:sms'").run();
    app.db.prepare("UPDATE settings SET value = '1' WHERE key = 'inspection:battery:sms_rank'").run();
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

    const rows = app.db.prepare(`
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
  });
});
