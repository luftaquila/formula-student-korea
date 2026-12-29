import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startQueue,
  boothOccupancy,
  SMS_CONFIG,
  withFailureTimeout,
  officialCookie,
  chiefCookie,
  queueOperatorCookie,
  queueManagerCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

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

describe('POST /api/admin/inspection/:type/:num/last-call', () => {
  it('sends the last-call SMS to the registered phone and audits outcomes', async (t) => {
    const transport = successfulSmsTransport();
    const app = await startQueue({ smsConfig: SMS_CONFIG, smsRequest: transport.request });
    t.after(app.close);
    const isolated = app.client;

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
    assert.match(transport.requests[0].body.content, /2번.*전기.*입차[\s\S]*페널티/);

    const log = app.db.prepare(`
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
    const failedLog = app.db.prepare(`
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
  });

  it('fails closed and audits when SMS configuration is unavailable', async (t) => {
    const app = await startQueue();
    t.after(app.close);
    const isolated = app.client;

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

    const log = app.db.prepare(`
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
  });
});

describe('Queue transition boundaries', () => {
  async function fixture(t) {
    const transport = successfulSmsTransport();
    const app = await startQueue({ smsRequest: transport.request, smsConfig: SMS_CONFIG });
    t.after(app.close);
    return { ...app.service, ...app, transport };
  }

  it('rejects partial booth numbers and nonboolean toggles without mutating occupancy', async (t) => {
    const f = await fixture(t);
    const base = '/api/admin/booths/battery/';
    for (const [path, body] of [['1x', { active: false }], ['1', { active: 'false' }], ['config', { count: '4x' }]]) {
      const response = await f.client.patch(base + path, { body, cookie: chiefCookie });
      assert.equal(response.status, 400, path);
    }
    const rows = f.db.prepare("SELECT active FROM booth WHERE inspection = 'battery'").all();
    assert.deepEqual(rows, [{ active: 1 }]);
  });

  it('recovers the stream when a post-commit snapshot fails and sends only the new rank SMS', async (t) => {
    const f = await fixture(t);
    const { db } = f;
    db.prepare("UPDATE settings SET value = 'TRUE' WHERE key = 'inspection:battery:sms'").run();
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'inspection:battery:sms_rank'").run();
    for (const num of [1, 2]) {
      const res = await f.client.post('/api/admin/register/battery', {
        body: { num, phone: `0100000000${num}` }, cookie: chiefCookie,
      });
      assert.equal(res.status, 201);
    }
    db.prepare("UPDATE inspection_queue SET timestamp = num").run();
    const stream = await fetch(f.baseUrl + '/api/events');
    const reader = stream.body.getReader();
    await reader.read();
    db.exec('ALTER TABLE inspection RENAME COLUMN hidden_from_register TO unavailable');
    const res = await f.client.post('/api/admin/cancel/battery', { body: { num: 1 }, cookie: officialCookie });
    db.exec('ALTER TABLE inspection RENAME COLUMN unavailable TO hidden_from_register');
    assert.equal(res.status, 200);
    assert.equal((await withFailureTimeout(reader.read(), 'stream reset')).done, true);
    await f.drain();
    assert.equal(f.transport.requests.length, 1);
    assert.equal(f.transport.requests[0].body.messages[0].to, '01000000002');
    const log = db.prepare("SELECT detail FROM logs WHERE action = 'queue.sse_broadcast'").get();
    assert.match(log.detail, /hidden_from_register/);
    const next = await fetch(f.baseUrl + '/api/events');
    assert.equal(next.status, 200);
    await next.body.cancel();
  });

  it('rolls back a failed entry before any post-commit event and preserves event order on retry', async (t) => {
    const f = await fixture(t);
    const stream = await fetch(f.baseUrl + '/api/events');
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    await reader.read();
    const post = (path, num = 1) => f.client.post('/api/admin/' + path, {
      body: { num, phone: '01000000001' }, cookie: chiefCookie,
    });
    const results = await Promise.all([post('register/battery'), post('register/battery')]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 400]);
    assert.equal((await post('cancel/battery')).status, 200);
    assert.equal((await post('penalties/battery/1/restore')).status, 200);
    f.db.exec("CREATE TRIGGER reject_entry BEFORE INSERT ON booth_log BEGIN SELECT RAISE(ABORT, 'reject'); END");
    assert.equal((await post('booths/battery/1/enter')).status, 500);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM inspection_queue").get().n, 1);
    assert.equal(f.db.prepare("SELECT occupied_by FROM booth WHERE inspection = 'battery'").get().occupied_by, null);
    f.db.exec("DROP TRIGGER reject_entry");
    assert.equal((await post('booths/battery/1/enter')).status, 200);
    const occupant = boothOccupancy(f.db, 'battery');
    for (const paused of [true, false]) {
      assert.equal((await f.client.patch('/api/admin/booths/battery/1/timer', {
        body: { ...occupant, paused }, cookie: officialCookie,
      })).status, 200);
    }
    const exit = await f.client.post('/api/admin/booths/battery/1/exit', { body: occupant, cookie: officialCookie });
    assert.equal(exit.status, 200);
    f.closeSse();
    const body = await withFailureTimeout((async () => {
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text;
        text += decoder.decode(value, { stream: true });
      }
    })(), 'transition events');
    assert.deepEqual([...body.matchAll(/^event: (.*)$/gm)].map(m => m[1]), [
      'queue', 'queue', 'penalties', 'queue', 'penalties', 'booth', 'queue', 'booth', 'booth', 'booth', 'queue',
    ]);
    assert.deepEqual(f.db.prepare("SELECT event FROM queue_log ORDER BY rowid").all().map(r => r.event),
      ['register', 'cancel', 'restore', 'enter']);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM inspection_history").get().n, 1);
  });
});
