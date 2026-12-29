import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openSse } from '../helpers/sse.mjs';
import { startScore, createCompetitionQueries, adminCookie } from './fixture.mjs';

const mainCompetitionQueries = createCompetitionQueries();

let fixture, baseUrl, client;

beforeEach(async () => {
  fixture = await startScore(mainCompetitionQueries);
  ({ baseUrl, client } = fixture);
});

afterEach(() => fixture?.close());

describe('Public score publication', () => {
  it('defaults to private and protects publication settings', async () => {
    const unauthenticated = await client.get('/api/score/publication?year=2026');
    assert.equal(unauthenticated.status, 401);

    const state = await client.get('/api/score/publication?year=2026', { cookie: adminCookie });
    assert.equal(state.status, 200);
    assert.deepEqual(await state.json(), { year: 2026, enabled: false });

    const publicData = await client.get('/api/score/public/2026');
    assert.equal(publicData.status, 404);

    const publicPage = await client.get('/public/2026');
    assert.equal(publicPage.status, 404);
  });

  it('validates publication updates', async () => {
    const badYear = await client.put('/api/score/publication', {
      cookie: adminCookie,
      body: { year: 1999, enabled: true },
    });
    assert.equal(badYear.status, 400);

    const badEnabled = await client.put('/api/score/publication', {
      cookie: adminCookie,
      body: { year: 2026, enabled: 1 },
    });
    assert.equal(badEnabled.status, 400);
  });

  async function enable() {
    const enabled = await client.put('/api/score/publication', {
      cookie: adminCookie,
      body: { year: 2026, enabled: true },
    });
    assert.equal(enabled.status, 200);
    assert.deepEqual(await enabled.json(), { year: 2026, enabled: true });
  }

  it('serves only the public table fields while enabled', async (t) => {
    await enable();
    const reads = t.mock.method(mainCompetitionQueries.teams, 'moduleEntries');
    const res = await client.get('/api/score/public/2026');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.year, 2026);
    assert.deepEqual(Object.keys(data).sort(), ['entries', 'events', 'year']);
    assert.deepEqual(data.entries['1'], { univ: '서울대', team: '팀A', type: 'EV' });
    assert.equal(data.events.some((event) => event.type === '내구'), false);
    assert.ok(data.events.some((event) => event.type === '가속'));
    assert.deepEqual(Object.keys(data.events.find((event) => event.type === '가속').records['1']), ['result', 'status']);

    const cached = await client.get('/api/score/public/2026');
    assert.equal(cached.status, 200);
    assert.equal(reads.mock.callCount(), 1, 'sequential public requests should reuse the short-lived snapshot');
  });

  it('publishes refresh notifications over the public SSE stream', async (t) => {
    await enable();
    const stream = await openSse(baseUrl + '/api/score/public/2026/events');
    t.after(stream.close);
    assert.equal((await stream.nextEvent()).event, 'init');

    const warm = await client.get('/api/score/public/2026');
    assert.equal(warm.status, 200);
    const reads = t.mock.method(mainCompetitionQueries.teams, 'moduleEntries');
    const [, update] = await Promise.all([
      stream.next('refresh'),
      client.put('/api/score/penalty', {
        cookie: adminCookie,
        body: { year: 2026, event_type: '가속', cone_penalty: 3, oc_penalty: 10, start_delay: 0 },
      }),
    ]);
    assert.equal(update.status, 200);

    const refreshed = await client.get('/api/score/public/2026');
    assert.equal(refreshed.status, 200);
    assert.equal(reads.mock.callCount(), 1, 'score updates should invalidate the public snapshot');
  });

  it('blocks public data again immediately after publication is disabled', async () => {
    await enable();
    const disabled = await client.put('/api/score/publication', {
      cookie: adminCookie,
      body: { year: 2026, enabled: false },
    });
    assert.equal(disabled.status, 200);

    const publicData = await client.get('/api/score/public/2026');
    assert.equal(publicData.status, 404);
    const publicEvents = await client.get('/api/score/public/2026/events');
    assert.equal(publicEvents.status, 404);
  });
});
