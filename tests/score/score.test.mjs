import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startScore,
  adminCookie,
  scoreOperatorCookie,
  scoreManagerCookie,
  unrelatedOfficialCookie,
} from './fixture.mjs';

let fixture, client, db;

before(async () => {
  fixture = await startScore();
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

describe('PUT /api/score/manual', () => {
  it('creates and updates a manual score', async () => {
    let res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1, score_type: 'report', value: 85 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1, score_type: 'report', value: 90 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const row = db.prepare(
      "SELECT value FROM score_manual WHERE year = 2026 AND team_num = 1 AND score_type = 'report'"
    ).get();
    assert.equal(row.value, 90);
  });

  it('rejects missing fields', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates year range (too low)', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 1999, team_num: 1, score_type: 'report', value: 10 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates year range (too high)', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2100, team_num: 1, score_type: 'report', value: 10 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates team_num (less than 1)', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 0, score_type: 'report', value: 10 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates score_type key length (>50 chars)', async () => {
    const longKey = 'a'.repeat(51);
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1, score_type: longKey, value: 10 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects legacy manual energy scores', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 2, score_type: 'energy', value: null },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects non-finite value (NaN)', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1, score_type: 'report', value: 'not-a-number' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('PUT /api/score/penalty', () => {
  it('upserts a penalty config', async () => {
    const res = await client.put('/api/score/penalty', {
      body: { year: 2026, event_type: '가속', cone_penalty: 2, oc_penalty: 10, start_delay: 5 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(
      db.prepare("SELECT cone_penalty, oc_penalty, start_delay FROM score_penalty WHERE year = 2026 AND event_type = '가속'").get(),
      { cone_penalty: 2, oc_penalty: 10, start_delay: 5 }
    );
  });

  it('rejects missing fields', async () => {
    const res = await client.put('/api/score/penalty', {
      body: { year: 2026 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects negative values', async () => {
    const res = await client.put('/api/score/penalty', {
      body: { year: 2026, event_type: '가속', cone_penalty: -1, oc_penalty: 0, start_delay: 0 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('defaults null values to 0', async () => {
    const res = await client.put('/api/score/penalty', {
      body: { year: 2026, event_type: '스키드패드', cone_penalty: null, oc_penalty: null, start_delay: null },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(
      db.prepare("SELECT cone_penalty, oc_penalty, start_delay FROM score_penalty WHERE year = 2026 AND event_type = '스키드패드'").get(),
      { cone_penalty: 0, oc_penalty: 0, start_delay: 0 }
    );
  });
});

describe('PUT /api/score/setting', () => {
  it('upserts a score setting', async () => {
    const res = await client.put('/api/score/setting', {
      body: { year: 2026, event_type: '가속', setting_key: 'total_score', value: 75 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.equal(
      db.prepare("SELECT value FROM score_setting WHERE year = 2026 AND event_type = '가속' AND setting_key = 'total_score'").get().value,
      75
    );
  });

  it('validates event_type key (empty)', async () => {
    const res = await client.put('/api/score/setting', {
      body: { year: 2026, event_type: '', setting_key: 'total_score', value: 75 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('validates setting_key (empty)', async () => {
    const res = await client.put('/api/score/setting', {
      body: { year: 2026, event_type: '가속', setting_key: '', value: 75 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rejects negative values', async () => {
    const res = await client.put('/api/score/setting', {
      body: { year: 2026, event_type: '가속', setting_key: 'total_score', value: -1 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('allows null value', async () => {
    const res = await client.put('/api/score/setting', {
      body: { year: 2026, event_type: '스키드패드', setting_key: 'cutoff', value: null },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    assert.equal(
      db.prepare("SELECT value FROM score_setting WHERE year = 2026 AND event_type = '스키드패드' AND setting_key = 'cutoff'").get().value,
      null
    );
  });
});

describe('GET /api/score/endurance (initial)', () => {
  it('returns empty object initially', async () => {
    const res = await client.get('/api/score/endurance?year=2026', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepStrictEqual(data, {});
  });
});

describe('Auth', () => {
  it('separates Score operation, management, unrelated grants, and audit access', async () => {
    assert.equal((await client.get('/api/score?year=2026', { cookie: scoreOperatorCookie })).status, 200);
    assert.equal((await client.get('/api/score?year=2026', { cookie: scoreManagerCookie })).status, 200);
    assert.equal((await client.get('/api/score?year=2026', { cookie: unrelatedOfficialCookie })).status, 403);
    assert.equal((await client.put('/api/score/penalty', { cookie: scoreOperatorCookie, body: {} })).status, 403);
    assert.equal((await client.put('/api/score/penalty', { cookie: scoreManagerCookie, body: {} })).status, 400);
    assert.equal((await client.get('/api/logs', { cookie: scoreOperatorCookie })).status, 403);
  });

  it('PUT /api/score/manual without auth returns 401', async () => {
    const res = await client.put('/api/score/manual', {
      body: { year: 2026, team_num: 1, score_type: 'report', value: 50 },
    });
    assert.equal(res.status, 401);
  });

  it('keeps the full score aggregation private', async () => {
    const res = await client.get('/api/score?year=2026');
    assert.equal(res.status, 401);
  });
});
