import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeAuthCookie } from '../helpers/test-utils.mjs';
import {
  startTraffic,
  openTrafficEvents,
  adminCookie,
  trafficOperatorCookie,
  trafficManagerCookie,
} from './fixture.mjs';

let fixture, baseUrl, client, db, refreshWirelessQuality;

before(async () => {
  fixture = await startTraffic();
  ({ baseUrl, client, db, refreshWirelessQuality } = fixture);
});

after(() => fixture?.close());

describe('Wireless sessions & arm', () => {
  it('state includes a per-event session row for each event', async () => {
    const res = await client.get('/api/wireless/state', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const s = await res.json();
    assert.ok(Array.isArray(s.sessions));
    assert.equal(s.sessions.length, 4);
    const types = s.sessions.map((x) => x.event_type).sort();
    assert.deepEqual(types, ['가속', '스키드패드', '오토크로스', '내구'].sort());
    // 각 세션은 arm 여부와 서버 검증 상태를 노출한다.
    for (const sess of s.sessions) {
      assert.equal(typeof sess.armed, 'boolean');
      assert.ok('verification' in sess);
      assert.ok('start_tick' in sess);
    }
  });

  it('POST /api/wireless/arm start arms the event with a captured boundary', async () => {
    const stopped = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'stop' }, cookie: adminCookie });
    assert.equal(stopped.status, 200);
    await refreshWirelessQuality('가속');
    const res = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'start', start_tick: '16000000' }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const sess = await res.json();
    assert.equal(sess.event_type, '가속');
    assert.equal(sess.armed, true);

    assert.equal(sess.start_tick, '16000000');
  });

  it('POST /api/wireless/arm stop disarms the event', async () => {
    const res = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'stop' }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const sess = await res.json();
    assert.equal(sess.armed, false);

  });

  it('POST /api/wireless/arm reset authoritatively clears the run identity', async () => {
    await refreshWirelessQuality('가속');
    const armed = await (await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'start', start_tick: '17000000' }, cookie: adminCookie })).json();
    assert.ok(armed.run_id);
    const res = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'reset' }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const sess = await res.json();
    assert.equal(sess.armed, false);

    assert.equal(sess.run_id, null);
    assert.equal(sess.saved_record_name, null);
    assert.equal(sess.saved_record_rowid, null);
  });

  it('POST /api/wireless/select shares team/event_name on the session', async () => {
    const res = await client.post('/api/wireless/select', {
      body: { event_type: '가속', team: { num: 7, univ: 'KAIST', team: 'EV' }, event_name: 'E2E-Select' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const sess = await res.json();
    assert.equal(sess.event_type, '가속');
    assert.equal(sess.event_name, 'E2E-Select');
    assert.ok(sess.team && sess.team.num === 7 && sess.team.univ === 'KAIST');
    const audit = db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.select' AND target = '가속'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(audit.actor_email, 'admin@test.com');
    const detail = JSON.parse(audit.detail);
    assert.equal(detail.after.team.num, 7);
    assert.equal(detail.after.event_name, 'E2E-Select');
  });

  it('POST /api/wireless/arm rejects invalid event/action (400)', async () => {
    const r1 = await client.post('/api/wireless/arm', { body: { event_type: '짐카나', action: 'start' }, cookie: adminCookie });
    assert.equal(r1.status, 400);
    const r2 = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'blink' }, cookie: adminCookie });
    assert.equal(r2.status, 400);
  });

  it('arm broadcasts wireless:session over SSE', async (t) => {
    await refreshWirelessQuality('스키드패드');
    const sse = await openTrafficEvents(t, baseUrl);
    const changed = sse.nextEvent('wireless:session');
    await client.post('/api/wireless/arm', { body: { event_type: '스키드패드', action: 'start', start_tick: '16000000' }, cookie: adminCookie });
    const ev = await changed;
    assert.ok(ev, 'received wireless:session');
    assert.equal(ev.data.event_type, '스키드패드');
    assert.equal(ev.data.armed, true);
    await client.post('/api/wireless/arm', { body: { event_type: '스키드패드', action: 'stop' }, cookie: adminCookie });
  });

  it('SSE init frame includes wireless.sessions', async (t) => {
    const sse = await openTrafficEvents(t, baseUrl);
    const { init } = sse;
    assert.ok(init);
    assert.ok(Array.isArray(init.data.wireless.sessions));
    assert.ok(Array.isArray(init.data.wireless.qualityFaults));
  });
});

describe('Wireless lease (per-event exclusive control)', () => {
  const otherCookie = makeAuthCookie({ email: 'other@test.com', name: 'Other', role: 'admin' });

  it("lets traffic.manage reclaim another user's lease while operate-only officials cannot", async () => {
    await refreshWirelessQuality('가속');
    const claim = await client.post('/api/wireless/lease/가속', { cookie: adminCookie });
    assert.equal(claim.status, 200);
    assert.equal((await claim.json()).controller, 'admin@test.com');

    const denied = await client.delete('/api/wireless/lease/가속', { cookie: trafficOperatorCookie });
    assert.equal(denied.status, 409);

    const reclaimed = await client.delete('/api/wireless/lease/가속', { cookie: trafficManagerCookie });
    assert.equal(reclaimed.status, 200);
    assert.equal((await reclaimed.json()).controller, null);
  });

  it('claim sets controller; another user is blocked (409); release clears', async () => {
    await refreshWirelessQuality('오토크로스');
    const claim = await client.post('/api/wireless/lease/오토크로스', { cookie: adminCookie });
    assert.equal(claim.status, 200);
    const sess = await claim.json();
    assert.equal(sess.controller, 'admin@test.com');

    // 다른 사용자는 arm·lease 모두 차단(409).
    const otherArm = await client.post('/api/wireless/arm', { body: { event_type: '오토크로스', action: 'start', start_tick: '16000000' }, cookie: otherCookie });
    assert.equal(otherArm.status, 409);
    const otherLease = await client.post('/api/wireless/lease/오토크로스', { cookie: otherCookie });
    assert.equal(otherLease.status, 409);

    const rejectedAudits = db.prepare(`
      SELECT action, actor_email, detail FROM logs
      WHERE level = 'warn' AND target = '오토크로스'
        AND action IN ('wireless.arm', 'wireless.lease')
      ORDER BY id DESC LIMIT 2
    `).all().reverse();
    assert.deepEqual(rejectedAudits.map((row) => row.action), ['wireless.arm', 'wireless.lease']);
    assert.ok(rejectedAudits.every((row) => row.actor_email === 'other@test.com'));
    assert.deepEqual(rejectedAudits.map((row) => JSON.parse(row.detail).operation), ['start', 'claim']);
    assert.ok(rejectedAudits.every((row) => JSON.parse(row.detail).reason.includes('다른 사용자가 제어 중')));

    // 보유자는 arm 가능.
    const ownArm = await client.post('/api/wireless/arm', { body: { event_type: '오토크로스', action: 'start', start_tick: '16000000' }, cookie: adminCookie });
    assert.equal(ownArm.status, 200);

    // 해제 후 controller 비워짐.
    const rel = await client.delete('/api/wireless/lease/오토크로스', { cookie: adminCookie });
    assert.equal(rel.status, 200);
    const relSess = await rel.json();
    assert.equal(relSess.controller, null);
    const audits = db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.lease' AND target = '오토크로스' AND level = 'info'
      ORDER BY id DESC LIMIT 2
    `).all().reverse();
    assert.deepEqual(audits.map((row) => JSON.parse(row.detail).operation), ['claim', 'release']);
    assert.ok(audits.every((row) => row.actor_email === 'admin@test.com'));
    await client.post('/api/wireless/arm', { body: { event_type: '오토크로스', action: 'stop' }, cookie: adminCookie });
  });

  it('logs a controlled database failure while claiming a lease', async () => {
    db.exec(`CREATE TRIGGER reject_lease_claim
      BEFORE UPDATE ON wireless_session
      WHEN OLD.event_type = '내구' AND NEW.controller IS NOT OLD.controller
      BEGIN SELECT RAISE(ABORT, 'injected lease failure'); END`);
    try {
      const res = await client.post('/api/wireless/lease/내구', { cookie: adminCookie });
      assert.equal(res.status, 500);
      const audit = db.prepare(`
        SELECT actor_email, detail FROM logs
        WHERE action = 'wireless.lease' AND level = 'warn' AND target = '내구'
        ORDER BY id DESC LIMIT 1
      `).get();
      assert.equal(audit.actor_email, 'admin@test.com');
      assert.equal(JSON.parse(audit.detail).operation, 'claim');
      assert.match(JSON.parse(audit.detail).error, /injected lease failure/);
    } finally {
      db.exec('DROP TRIGGER reject_lease_claim');
    }
  });

  it('lease/arm without auth returns 401', async () => {
    const a = await client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'start' } });
    assert.equal(a.status, 401);
    const l = await client.post('/api/wireless/lease/가속');
    assert.equal(l.status, 401);
  });
});

describe('Wireless lease (per-session identity)', () => {
  // 같은 계정(이메일)이라도 브라우저 탭(X-Session-Id)별로 controller가 구분돼야 한 탭의
  // claim/takeover가 다른 탭에 잘못 반영되지 않는다.
  const ET = '스키드패드';
  const sid1 = { 'X-Session-Id': 'tab-1' };
  const sid2 = { 'X-Session-Id': 'tab-2' };

  it('distinguishes same-account sessions; control gated to holder; takeover transfers', async () => {
    await refreshWirelessQuality(ET);
    // 탭1 claim → controller = email#tab-1
    const c1 = await client.post(`/api/wireless/lease/${encodeURIComponent(ET)}`, { cookie: adminCookie, headers: sid1 });
    assert.equal(c1.status, 200);
    assert.equal((await c1.json()).controller, 'admin@test.com#tab-1');

    // 탭2(같은 계정 다른 세션) claim은 409 — 다른 세션 점유 중, 명시적 가로채기 필요.
    const c2 = await client.post(`/api/wireless/lease/${encodeURIComponent(ET)}`, { cookie: adminCookie, headers: sid2 });
    assert.equal(c2.status, 409);

    // 제어는 점유 세션만: 탭2 arm 409, 탭1 arm 200. 409 메시지는 #sid를 가려 email만 노출.
    const arm2 = await client.post('/api/wireless/arm', { body: { event_type: ET, action: 'start', start_tick: '16000000' }, cookie: adminCookie, headers: sid2 });
    assert.equal(arm2.status, 409);
    const msg = await arm2.text();
    assert.ok(msg.includes('admin@test.com') && !msg.includes('#tab-1'), 'controller label hides session id');
    const arm1 = await client.post('/api/wireless/arm', { body: { event_type: ET, action: 'start', start_tick: '16000000' }, cookie: adminCookie, headers: sid1 });
    assert.equal(arm1.status, 200);

    // 가로채기: 같은 계정은 자기 다른 세션 lease를 회수(DELETE) 후 claim 가능.
    const del2 = await client.delete(`/api/wireless/lease/${encodeURIComponent(ET)}`, { cookie: adminCookie, headers: sid2 });
    assert.equal(del2.status, 200);
    const c2b = await client.post(`/api/wireless/lease/${encodeURIComponent(ET)}`, { cookie: adminCookie, headers: sid2 });
    assert.equal(c2b.status, 200);
    assert.equal((await c2b.json()).controller, 'admin@test.com#tab-2');

    // 가로채기당한 탭1은 더 이상 제어 못 함(409).
    const arm1b = await client.post('/api/wireless/arm', { body: { event_type: ET, action: 'start', start_tick: '16000000' }, cookie: adminCookie, headers: sid1 });
    assert.equal(arm1b.status, 409);

    await client.delete(`/api/wireless/lease/${encodeURIComponent(ET)}`, { cookie: adminCookie, headers: sid2 });
    await client.post('/api/wireless/arm', { body: { event_type: ET, action: 'stop' }, cookie: adminCookie, headers: sid2 });
  });
});
