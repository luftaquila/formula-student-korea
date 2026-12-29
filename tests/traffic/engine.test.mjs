import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import { startTraffic, adminCookie, openTrafficEvents } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

describe('Wireless server-authoritative record engine', () => {
  const fixture = useTestApp(startTraffic, { perTest: true });
  const YEAR = CURRENT_YEAR;
  const tbl = (name) => `FSK ${YEAR} ${name}`;

  it('computes and saves a start→finish record from ingested events', async () => {
    const ev = '오토크로스';
    const NS = 'eng-ax-s', NF = 'eng-ax-f', NAME = 'ENG-AX';
    await fixture.client.put(`/api/wireless/mapping/${NS}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.put(`/api/wireless/mapping/${NF}`, { body: { event_type: ev, role: 'finish' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 5, univ: 'SNU', team: 'RT' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    const armResponse = await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    const armedSession = await armResponse.json();
    assert.match(armedSession.run_id, /^[0-9a-f-]{36}$/i, 'new run has a stable id');
    assert.equal(armedSession.saved_record_name, null);
    assert.equal(armedSession.saved_record_rowid, null);
    // 출발 100000ms, 도착 160000ms → 결과 60000ms
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NS, master_tick: '1600000000', ev_seq: 1 }] }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NF, master_tick: '2560000000', ev_seq: 1 }] }, cookie: adminCookie });

    const res = await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const rows = await res.json();
    const saved = rows.find((r) => r.type === ev && r.result === 60000 && r.num === 5 && r.team === 'RT');
    assert.ok(saved, 'saved record present');

    const state = await (await fixture.client.get('/api/wireless/state', { cookie: adminCookie })).json();
    const savedSession = state.sessions.find((session) => session.event_type === ev);
    assert.equal(savedSession.run_id, armedSession.run_id, 'record remains bound to the armed run');
    assert.equal(savedSession.saved_record_name, tbl(NAME));
    assert.equal(savedSession.saved_record_rowid, saved.rowid, 'session exposes the exact saved row for reconnect recovery');

    await fixture.client.delete(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NS}`, { cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NF}`, { cookie: adminCookie });
  });

  it('computes skidpad lap2 + lap4 sum', async () => {
    const ev = '스키드패드';
    const N = 'eng-sk', NAME = 'ENG-SK';
    await fixture.client.put(`/api/wireless/mapping/${N}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 8, univ: 'KU', team: 'SK' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    // 5회 통과(10초 간격, 마지막 20초): lap2=10초, lap4=20초 → 합 30초
    const ticks = ['1600000000', '1760000000', '1920000000', '2080000000', '2400000000'];
    for (let i = 0; i < ticks.length; i++) {
      await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: N, master_tick: ticks[i], ev_seq: i + 1 }] }, cookie: adminCookie });
    }
    const res = await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const rows = await res.json();
    assert.ok(rows.some((r) => r.type === ev && r.result === 30000 && r.num === 8), 'skidpad lap2+lap4 saved');

    await fixture.client.delete(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${N}`, { cookie: adminCookie });
  });

  it('appends endurance laps into a single record (result=total, detail=lap list)', async () => {
    const ev = '내구';
    const N = 'eng-en', NAME = 'ENG-EN';
    await fixture.client.put(`/api/wireless/mapping/${N}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 12, univ: 'HU', team: 'EN' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    // 4회 통과: 첫 통과=출발선, 이후 랩 10/20/15초 → 총합 45초, detail 3개
    const ticks = ['1600000000', '1760000000', '2080000000', '2320000000'];
    for (let i = 0; i < ticks.length; i++) {
      await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: N, master_tick: ticks[i], ev_seq: i + 1 }] }, cookie: adminCookie });
    }
    const rows = await (await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie })).json();
    const mine = rows.filter((r) => r.type === ev && r.num === 12);
    assert.equal(mine.length, 1, '랩이 한 기록에 이어붙는다(행 1개)');
    assert.equal(mine[0].result, 45000, '총합 시간');
    assert.equal(mine[0].detail, '00:10.000 / 00:20.000 / 00:15.000', '랩 목록 detail');
    const audits = fixture.db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.record' AND level = 'info' AND target = ?
      ORDER BY id
    `).all(tbl(NAME));
    assert.equal(audits.length, 3, 'first lap insert and every later lap update are audited');
    assert.ok(audits.every((row) => row.actor_email === 'system'));
    const lastAudit = JSON.parse(audits.at(-1).detail);
    assert.equal(lastAudit.run_id?.length > 0, true);
    assert.equal(lastAudit.after.num, 12);
    assert.equal(lastAudit.before.result, 30000);
    assert.equal(lastAudit.before.detail, '00:10.000 / 00:20.000');
    assert.equal(lastAudit.after.result, 45000);
    assert.equal(lastAudit.after.detail, '00:10.000 / 00:20.000 / 00:15.000');

    await fixture.client.delete(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${N}`, { cookie: adminCookie });
  });

  it('finalizes a partial wireless endurance record when quick edit sets a status', async t => {
    const ev = '내구';
    const N = 'eng-en-status', NAME = 'ENG-EN-STATUS';
    await fixture.client.put(`/api/wireless/mapping/${N}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', {
      body: { event_type: ev, team: { num: 13, univ: 'HU', team: 'EN Status' }, event_name: NAME },
      cookie: adminCookie,
    });
    await fixture.refreshWirelessQuality(ev);
    await fixture.client.post('/api/wireless/arm', {
      body: { event_type: ev, action: 'start', start_tick: '3200000000' }, cookie: adminCookie,
    });

    for (const [index, tick] of ['3200000000', '3360000000'].entries()) {
      await fixture.client.post('/api/wireless/ingest', {
        body: { events: [{ node_id: N, master_tick: tick, ev_seq: index + 101 }] },
        cookie: adminCookie,
      });
    }
    const before = await (await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie })).json();
    assert.equal(before.length, 1);
    assert.equal(before[0].result, 10000);

    const stream = await openTrafficEvents(t, fixture.baseUrl);
    const closing = stream.next('wireless:session', session => session.event_type === ev);
    const classified = await fixture.client.patch(`/api/records/${encodeURIComponent(tbl(NAME))}/${before[0].rowid}`, {
      body: { field: 'status', value: 'DSQ' }, cookie: adminCookie,
    });
    assert.equal(classified.status, 200);
    const closed = await closing;
    assert.equal(closed.finished, true);
    assert.equal(closed.saved_record_id, before[0].recordId);

    await fixture.client.post('/api/wireless/ingest', {
      body: { events: [{ node_id: N, master_tick: '3520000000', ev_seq: 103 }] },
      cookie: adminCookie,
    });
    const after = await (await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie })).json();
    assert.equal(after.length, 1);
    assert.equal(after[0].status, 'DSQ');
    assert.equal(after[0].result, 10000, 'late sensor packet must not alter the preserved raw time');
    assert.equal(after[0].detail, '00:10.000');

    await fixture.client.delete(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${N}`, { cookie: adminCookie });
  });

  it('saves a DNF status with a nullable result via /api/wireless/status', async () => {
    const ev = '오토크로스', NAME = 'ENG-DNF';
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { id: 3, num: 3, univ: 'A', team: 'B' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    const armed = await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    const res = await fixture.client.post('/api/wireless/status', {
      body: { event_type: ev, status: 'DNF', expectedRunId: (await armed.json()).run_id, expectedTeamId: 3, expectedEventName: NAME },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const rows = await (await fixture.client.get(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie })).json();
    assert.ok(rows.some((r) => r.type === ev && r.result === null && r.status === 'DNF' && r.num === 3), 'DNF status record saved');
    const dnfAudit = fixture.db.prepare(`
      SELECT actor_email, detail FROM logs
      WHERE action = 'wireless.status' AND target = ? ORDER BY id DESC LIMIT 1
    `).get(tbl(NAME));
    assert.equal(dnfAudit.actor_email, 'admin@test.com');
    assert.equal(JSON.parse(dnfAudit.detail).after.num, 3);
    const recordAudit = fixture.db.prepare(`
      SELECT actor_email FROM logs
      WHERE action = 'wireless.record' AND target = ? ORDER BY id DESC LIMIT 1
    `).get(tbl(NAME));
    assert.equal(recordAudit.actor_email, 'admin@test.com');
    await fixture.client.delete(`/api/records/${encodeURIComponent(tbl(NAME))}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
  });

  it('status without a selection returns 400', async () => {
    const ev = '오토크로스';
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: null, event_name: null }, cookie: adminCookie });
    const res = await fixture.client.post('/api/wireless/status', { body: { event_type: ev, status: 'DNS' }, cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('does NOT save when the event is not armed (dormant)', async () => {
    const ev = '오토크로스';
    const NS = 'eng-na-s', NF = 'eng-na-f', NAME = 'ENG-NOARM';
    await fixture.client.put(`/api/wireless/mapping/${NS}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.put(`/api/wireless/mapping/${NF}`, { body: { event_type: ev, role: 'finish' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 9, univ: 'X', team: 'Y' }, event_name: NAME }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie }); // 미무장
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NS, master_tick: '1700000000', ev_seq: 9 }] }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NF, master_tick: '1700160000', ev_seq: 9 }] }, cookie: adminCookie });

    const list = await (await fixture.client.get('/api/records', { cookie: adminCookie })).json();
    assert.ok(!list.includes(tbl(NAME)), '미무장 시 기록 테이블 미생성');

    await fixture.client.delete(`/api/wireless/mapping/${NS}`, { cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NF}`, { cookie: adminCookie });
  });

  it('skidpad does NOT save when a lap is negative (reordered)', async () => {
    const ev = '스키드패드';
    const N = 'sk-neg', NAME = 'ENG-SK-NEG';
    await fixture.client.put(`/api/wireless/mapping/${N}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 12, univ: 'A', team: 'B' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    // 5회 통과인데 5번째(lap4)가 4번째보다 앞선 tick → lap4 음수 → 저장 안 함
    const ticks = ['1600000000', '1760000000', '1920000000', '2080000000', '2000000000'];
    for (let i = 0; i < ticks.length; i++) {
      await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: N, master_tick: ticks[i], ev_seq: i + 1 }] }, cookie: adminCookie });
    }
    const list = await (await fixture.client.get('/api/records', { cookie: adminCookie })).json();
    assert.ok(!list.includes(tbl(NAME)), '음수 lap이면 저장하지 않음');
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${N}`, { cookie: adminCookie });
  });
});

describe('Wireless save guards', () => {
  const fixture = useTestApp(startTraffic, { perTest: true });
  const YEAR = CURRENT_YEAR;

  it('select rejects a malformed team (400)', async () => {
    const r1 = await fixture.client.post('/api/wireless/select', { body: { event_type: '가속', team: { num: '5', univ: 'X', team: 'Y' } }, cookie: adminCookie });
    assert.equal(r1.status, 400); // num이 문자열
    const r2 = await fixture.client.post('/api/wireless/select', { body: { event_type: '가속', team: { num: 0, univ: 'X', team: 'Y' } }, cookie: adminCookie });
    assert.equal(r2.status, 400); // num < 1
    const r3 = await fixture.client.post('/api/wireless/select', { body: { event_type: '가속', team: { num: 5, univ: '', team: 'Y' } }, cookie: adminCookie });
    assert.equal(r3.status, 400); // univ 빈값
  });

  it('select allows clearing (null team/name)', async () => {
    const res = await fixture.client.post('/api/wireless/select', { body: { event_type: '가속', team: null, event_name: null }, cookie: adminCookie });
    assert.equal(res.status, 200);
  });

  it('allows a status before the event is armed', async () => {
    const ev = '오토크로스';
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { id: 4, num: 4, univ: 'A', team: 'B' }, event_name: 'ENG-NOARM-DNF' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    const res = await fixture.client.post('/api/wireless/status', {
      body: { event_type: ev, status: 'DNS', expectedRunId: null, expectedTeamId: 4, expectedEventName: 'ENG-NOARM-DNF' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.record.status, 'DNS');
    assert.equal(body.record.result, null);
    await fixture.client.delete(`/api/records/${encodeURIComponent(body.name)}/${body.record.rowid}`, { cookie: adminCookie });
  });

  it('does NOT save a negative (out-of-order) result', async () => {
    const ev = '오토크로스';
    const NS = 'eng-neg-s', NF = 'eng-neg-f', NAME = 'ENG-NEG';
    await fixture.client.put(`/api/wireless/mapping/${NS}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.put(`/api/wireless/mapping/${NF}`, { body: { event_type: ev, role: 'finish' }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 6, univ: 'A', team: 'B' }, event_name: NAME }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000' }, cookie: adminCookie });
    // 출발 tick=3200000000(200000ms), 도착 tick=1600000000(100000ms) → 도착이 앞섬 → 음수 → 미저장
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NS, master_tick: '3200000000', ev_seq: 1 }] }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NF, master_tick: '1600000000', ev_seq: 1 }] }, cookie: adminCookie });
    const list = await (await fixture.client.get('/api/records', { cookie: adminCookie })).json();
    assert.ok(!list.includes(`FSK ${YEAR} ${NAME}`), '음수 결과는 저장하지 않음');
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NS}`, { cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NF}`, { cookie: adminCookie });
  });

  // bind-at-arm: arm 본문에 실린 팀으로 귀속이 고정 → arm 후 select가 팀을 바꿔도 기록은 arm 시점 팀.
  it('binds team at arm; a later select change does NOT re-attribute the record', async () => {
    const ev = '오토크로스';
    const NS = 'bind-s', NF = 'bind-f', NAME = 'ENG-BIND';
    await fixture.client.put(`/api/wireless/mapping/${NS}`, { body: { event_type: ev, role: 'start' }, cookie: adminCookie });
    await fixture.client.put(`/api/wireless/mapping/${NF}`, { body: { event_type: ev, role: 'finish' }, cookie: adminCookie });
    await fixture.refreshWirelessQuality(ev);
    // arm 본문에 팀A(num 21) + event_name을 실어 bind-at-arm
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'start', start_tick: '1600000000', team: { num: 21, univ: 'AU', team: 'TeamA' }, event_name: NAME }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NS, master_tick: '1600000000', ev_seq: 1 }] }, cookie: adminCookie }); // 출발
    // 런 진행 중 팀B(num 22)로 select 변경 — 귀속은 바뀌면 안 됨
    await fixture.client.post('/api/wireless/select', { body: { event_type: ev, team: { num: 22, univ: 'BU', team: 'TeamB' }, event_name: NAME }, cookie: adminCookie });
    await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: NF, master_tick: '2560000000', ev_seq: 1 }] }, cookie: adminCookie }); // 도착(60초)
    const rows = await (await fixture.client.get(`/api/records/${encodeURIComponent(`FSK ${YEAR} ${NAME}`)}`, { cookie: adminCookie })).json();
    assert.ok(rows.some((r) => r.num === 21 && r.team === 'TeamA' && r.result === 60000), 'arm 시점 팀A로 귀속');
    assert.ok(!rows.some((r) => r.num === 22), '중간 select의 팀B로 귀속되지 않음');
    await fixture.client.delete(`/api/records/${encodeURIComponent(`FSK ${YEAR} ${NAME}`)}`, { cookie: adminCookie });
    await fixture.client.post('/api/wireless/arm', { body: { event_type: ev, action: 'stop' }, cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NS}`, { cookie: adminCookie });
    await fixture.client.delete(`/api/wireless/mapping/${NF}`, { cookie: adminCookie });
  });

  it('arm green rejects a malformed team in the body (400)', async () => {
    const res = await fixture.client.post('/api/wireless/arm', { body: { event_type: '가속', action: 'start', start_tick: '100', team: { num: 0, univ: 'X', team: 'Y' } }, cookie: adminCookie });
    assert.equal(res.status, 400);
  });

  it('ingest rejects an event with a missing master_tick', async () => {
    const res = await fixture.client.post('/api/wireless/ingest', { body: { events: [{ node_id: 'no-tick', ev_seq: 1 }] }, cookie: adminCookie });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.stored, 0, 'master_tick 없는 이벤트는 저장 안 함');
    assert.equal(body.rejected, 1, 'rejected로 계수');
  });

  it('ingest rejects an event with a missing ev_seq so dedupe cannot be bypassed by NULL', async () => {
    const event = { node_id: 'no-seq', master_tick: '123456' };
    const r1 = await fixture.client.post('/api/wireless/ingest', { body: { checkpoints: false, events: [event] }, cookie: adminCookie });
    const r2 = await fixture.client.post('/api/wireless/ingest', { body: { checkpoints: false, events: [event] }, cookie: adminCookie });
    assert.equal((await r1.json()).stored, 0);
    const body = await r2.json();
    assert.equal(body.stored, 0, 'ev_seq 없는 이벤트는 저장 안 함');
    assert.equal(body.rejected, 1, '재전송도 rejected로 계수');
    const count = fixture.db.prepare("SELECT COUNT(*) AS c FROM wireless_event WHERE node_id = ? AND master_tick = ?").get('no-seq', '123456').c;
    assert.equal(count, 0, 'NULL ev_seq 중복 row가 남지 않아야 함');
  });

  it('persists structured warnings for early wireless business rejections', async () => {
    const beforeId = fixture.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM logs').get().id;
    const oversized = Array.from({ length: 201 }, (_, index) => ({
      node_id: `oversized-${index}`, master_tick: String(index + 1), ev_seq: index + 1,
    }));
    const requests = [
      fixture.client.post('/api/wireless/ingest', { body: { events: oversized }, cookie: adminCookie }),
      fixture.client.post('/api/wireless/select', { body: { event_type: '짐카나' }, cookie: adminCookie }),
      fixture.client.post('/api/wireless/select', {
        body: { event_type: '가속', team: { num: 0, univ: 'X', team: 'Y' } }, cookie: adminCookie,
      }),
      fixture.client.post('/api/wireless/arm', {
        body: { event_type: '가속', action: 'start', start_tick: {} }, cookie: adminCookie,
      }),
      fixture.client.post('/api/wireless/lease/짐카나', { cookie: adminCookie }),
      fixture.client.delete('/api/wireless/lease/짐카나', { cookie: adminCookie }),
    ];
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map((response) => response.status), [400, 400, 400, 400, 400, 400]);

    await fixture.client.post('/api/wireless/select', {
      body: { event_type: '오토크로스', team: null, event_name: null },
      cookie: adminCookie,
    });
    await fixture.client.post('/api/wireless/arm', {
      body: { event_type: '오토크로스', action: 'stop' }, cookie: adminCookie,
    });
    const dnf = await fixture.client.post('/api/wireless/status', {
      body: { event_type: '오토크로스', status: 'DNF' }, cookie: adminCookie,
    });
    assert.equal(dnf.status, 400);

    const warnings = fixture.db.prepare(`
      SELECT action, actor_email, target, detail FROM logs
      WHERE id > ? AND level = 'warn'
        AND action IN ('wireless.ingest', 'wireless.select', 'wireless.arm', 'wireless.lease', 'wireless.status')
      ORDER BY id
    `).all(beforeId);
    const actions = new Set(warnings.map((row) => row.action));
    assert.deepEqual(actions, new Set([
      'wireless.ingest', 'wireless.select', 'wireless.arm', 'wireless.lease', 'wireless.status',
    ]));
    for (const row of warnings) {
      const detail = JSON.parse(row.detail);
      assert.equal(row.actor_email, 'admin@test.com');
      assert.equal(typeof detail.operation, 'string');
      assert.equal(typeof detail.reason, 'string');
      assert.ok(row.target);
    }
  });
});
