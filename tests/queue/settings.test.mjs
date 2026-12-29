import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startQueue, SMS_CONFIG, officialCookie, chiefCookie } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

let fixture, client, db;

before(async () => {
  fixture = await startQueue({
    fetchImpl: async () => { throw new Error('injected provider lookup failure'); },
  });
  ({ client, db } = fixture);
});

after(() => fixture?.close());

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

  it('enables SMS only for the selected inspection when provider config is available', async (t) => {
    const app = await startQueue({ smsConfig: SMS_CONFIG });
    t.after(app.close);
    const isolated = app.client;

    const updated = await isolated.patch('/api/admin/settings/battery', {
      body: { sms: true }, cookie: chiefCookie,
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { sms: true, smsRank: 3, cancelPenalty: 10 });
    const electric = await isolated.get('/api/admin/settings/electric', { cookie: officialCookie });
    assert.deepEqual(await electric.json(), { sms: false, smsRank: 3, cancelPenalty: 10 });
  });

  // 회귀: 제공자 설정 조회 실패가 검차별 sms 값을 덮어쓰면 안 된다. 예전에는 실패 경로에서
  // sms=FALSE를 영속화해서 email 부팅 레이스 한 번에 관리자가 켠 SMS가 조용히 꺼졌다.
  it('a failing loadSmsConfig must not overwrite per-inspection SMS settings', async () => {
    db.prepare("UPDATE settings SET value = 'TRUE' WHERE key = 'inspection:battery:sms'").run();
    await fixture.service.loadSmsConfig();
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
