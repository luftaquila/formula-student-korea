import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startInspection,
  adminCookie,
  officialCookie,
  inspectionOperatorCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

let fixture, baseUrl, client;

before(async () => {
  fixture = await startInspection();
  ({ baseUrl, client } = fixture);
});

after(() => fixture?.close());

describe('SSE broadcast on data changes', () => {
  let sseItemId;

  before(async () => {
    const catRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'SSECat' },
      cookie: adminCookie,
    });
    const catId = Number((await catRes.json()).id);
    const subRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: catId, name: 'SSESub' },
      cookie: adminCookie,
    });
    const subId = Number((await subRes.json()).id);
    const grpRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'group', parent_id: subId, name: 'SSEGrp' },
      cookie: adminCookie,
    });
    const grpId = Number((await grpRes.json()).id);
    const itemRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'SSEItem', answer_type: 'passfail' },
      cookie: adminCookie,
    });
    sseItemId = Number((await itemRes.json()).id);
  });

  it('SSE endpoint returns event stream with init event', async () => {
    const controller = new AbortController();
    try {
      const res = await fetch(`${baseUrl}/api/sheet/events`, {
        headers: { Cookie: officialCookie },
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const reader = res.body.getReader();
      const { value } = await reader.read();
      const text = new TextDecoder().decode(value);
      assert.ok(text.includes('event: init'), 'should receive init event');
      reader.releaseLock();
    } finally {
      controller.abort();
    }
  });

  it('answer update triggers SSE broadcast', async () => {
    // Connect SSE client
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/sheet/events`, {
      headers: { Cookie: officialCookie },
      signal: controller.signal,
    });
    const reader = sseRes.body.getReader();

    // Read past init event
    await reader.read();

    // Trigger answer update
    await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 50, item_id: sseItemId, value: 'PASS' },
      cookie: officialCookie,
    });

    // Read broadcast event (with timeout)
    const readWithTimeout = () => Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
    ]);

    try {
      const { value } = await readWithTimeout();
      const text = new TextDecoder().decode(value);
      assert.ok(text.includes('event: answer'), 'should receive answer broadcast event');
      assert.ok(text.includes('"team_num":50'), 'broadcast should include team_num');
      assert.ok(!text.includes('"version"'), 'broadcast must not include an answer version');
    } finally {
      controller.abort();
      reader.releaseLock();
    }
  });

  it('terminates an established SSE stream after Inspection permission is revoked', async () => {
    let allowed = true;
    const isolatedServer = await startInspection({
      validateUserCacheTtl: 0,
      validateUser: async () => ({
        valid: true,
        role: 'official',
        permissions: allowed ? ['inspection.operate'] : [],
      }),
    });
    const created = isolatedServer.service;
    const controller = new AbortController();
    let reader;
    try {
      const response = await fetch(`${isolatedServer.baseUrl}/api/sheet/events`, {
        headers: { Cookie: inspectionOperatorCookie },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      reader = response.body.getReader();
      const initial = await reader.read();
      assert.match(new TextDecoder().decode(initial.value), /event: init/);

      allowed = false;
      await created.revalidateSse();
      const closed = await reader.read();
      assert.equal(closed.done, true);
    } finally {
      controller.abort();
      try { reader?.releaseLock(); } catch {}
      await isolatedServer.close();
    }
  });

  for (const [label, failedValidation, expectedReason] of [
    ['returns a transient failure', { valid: false, transient: true }, 'auth_unavailable'],
    ['throws', new Error('Auth unavailable'), 'auth_error'],
  ]) {
    it(`terminates an established SSE stream when Auth ${label}`, async () => {
      let validation = {
        valid: true,
        role: 'official',
        permissions: ['inspection.operate'],
      };
      const isolatedServer = await startInspection({
        validateUserCacheTtl: 0,
        validateUser: async () => {
          if (validation instanceof Error) throw validation;
          return validation;
        },
      });
      const created = isolatedServer.service;
      const controller = new AbortController();
      let reader;
      try {
        const response = await fetch(`${isolatedServer.baseUrl}/api/sheet/events`, {
          headers: { Cookie: inspectionOperatorCookie },
          signal: controller.signal,
        });
        assert.equal(response.status, 200);
        reader = response.body.getReader();
        const initial = await reader.read();
        assert.match(new TextDecoder().decode(initial.value), /event: init/);

        validation = failedValidation;
        await created.revalidateSse();
        created.sourceEvent('answer', { year: CURRENT_YEAR, team_num: 50 });
        const next = await reader.read();
        assert.equal(next.done, true, 'protected data must not be delivered without successful Auth revalidation');
        const audit = created.db.prepare(`
          SELECT detail FROM logs
          WHERE module = 'inspection' AND action = 'sse.revalidate'
          ORDER BY id DESC LIMIT 1
        `).get();
        assert.equal(JSON.parse(audit.detail).reason, expectedReason);
      } finally {
        controller.abort();
        try { reader?.releaseLock(); } catch {}
        await isolatedServer.close();
      }
    });
  }
});
