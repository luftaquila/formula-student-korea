import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startInspection,
  adminCookie,
  chiefCookie,
  officialCookie,
  inspectionOperatorCookie,
  inspectionManagerCookie,
  queueManagerCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();
const NEXT_YEAR = CURRENT_YEAR + 1;

let fixture, client, db;

before(async () => {
  fixture = await startInspection();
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

describe('Explicit Inspection permissions', () => {
  it('separates operation, template management, and Queue grants', async () => {
    const operate = await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, {
      cookie: inspectionOperatorCookie,
    });
    assert.equal(operate.status, 200);

    const manageDenied = await client.post('/api/sheet/template', {
      cookie: inspectionOperatorCookie,
      body: {},
    });
    assert.equal(manageDenied.status, 403);
    const manageAllowed = await client.post('/api/sheet/template', {
      cookie: inspectionManagerCookie,
      body: {},
    });
    assert.equal(manageAllowed.status, 400);

    const queueDenied = await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, {
      cookie: queueManagerCookie,
    });
    assert.equal(queueDenied.status, 403);
  });
});

describe('Next-year Inspection preparation', () => {
  it('allows template, answer, memo, result, reorder, and delete mutations', async () => {
    try {
      const category = await client.post('/api/sheet/template', {
        body: { year: NEXT_YEAR, level: 'category', name: 'Next Category', sort_order: 0 },
        cookie: adminCookie,
      });
      assert.equal(category.status, 200);
      const categoryId = Number((await category.json()).id);

      const secondCategory = await client.post('/api/sheet/template', {
        body: { year: NEXT_YEAR, level: 'category', name: 'Next Category 2', sort_order: 1 },
        cookie: adminCookie,
      });
      assert.equal(secondCategory.status, 200);
      const secondCategoryId = Number((await secondCategory.json()).id);

      const subcategory = await client.post('/api/sheet/template', {
        body: { year: NEXT_YEAR, level: 'subcategory', parent_id: categoryId, name: 'Next Subcategory' },
        cookie: adminCookie,
      });
      const subcategoryId = Number((await subcategory.json()).id);
      const group = await client.post('/api/sheet/template', {
        body: { year: NEXT_YEAR, level: 'group', parent_id: subcategoryId, name: 'Next Group' },
        cookie: adminCookie,
      });
      const groupId = Number((await group.json()).id);
      const item = await client.post('/api/sheet/template', {
        body: {
          year: NEXT_YEAR,
          level: 'item',
          parent_id: groupId,
          name: 'Next Item',
          answer_type: 'passfail',
        },
        cookie: adminCookie,
      });
      const itemId = Number((await item.json()).id);

      const answer = await client.put('/api/sheet/answer', {
        body: { year: NEXT_YEAR, team_num: 9090, item_id: itemId, value: 'PASS', expectedValue: '' },
        cookie: officialCookie,
      });
      assert.equal(answer.status, 200, await answer.clone().text());

      const memo = await client.put('/api/sheet/memo', {
        body: { year: NEXT_YEAR, team_num: 9090, item_id: itemId, memo: 'prepared', expectedMemo: '' },
        cookie: officialCookie,
      });
      assert.equal(memo.status, 200, await memo.clone().text());

      const result = await client.put('/api/sheet/category-result', {
        body: { year: NEXT_YEAR, team_num: 9090, category_id: categoryId, result: 'PASS',
          expectedResult: '', expectedAnswers: { [itemId]: 'PASS' } },
        cookie: officialCookie,
      });
      assert.equal(result.status, 200, await result.clone().text());

      const reorder = await client.post('/api/sheet/template/reorder', {
        body: {
          items: [
            { id: categoryId, sort_order: 1 },
            { id: secondCategoryId, sort_order: 0 },
          ],
        },
        cookie: adminCookie,
      });
      assert.equal(reorder.status, 200, await reorder.clone().text());

      const deleted = await client.delete(`/api/sheet/template/${secondCategoryId}`, {
        cookie: adminCookie,
      });
      assert.equal(deleted.status, 200, await deleted.clone().text());
    } finally {
      db.prepare("DELETE FROM sheet_template WHERE year = ?").run(NEXT_YEAR);
    }
  });
});

describe('Inspection mutation preflight auditing', () => {
  it('audits every inactive-team branch, a lookup failure, and missing template targets', async (t) => {
    const { db: rawDb, client: isolated, close } = await startInspection();
    t.after(close);
    rawDb.exec(`
      CREATE TABLE competition_team (
        id INTEGER PRIMARY KEY,
        year INTEGER NOT NULL,
        num INTEGER NOT NULL,
        active INTEGER NOT NULL
      );
      INSERT INTO competition_team (id, year, num, active) VALUES
        (991, ${CURRENT_YEAR}, 991, 0),
        (992, ${CURRENT_YEAR}, 992, 1);
    `);
    const inactiveRequests = [
      () => isolated.put('/api/sheet/answer', {
        body: { year: CURRENT_YEAR, team_num: 991, item_id: 1, value: 'PASS' }, cookie: officialCookie,
      }),
      () => isolated.put('/api/sheet/memo', {
        body: { year: CURRENT_YEAR, team_num: 991, item_id: 1, memo: 'memo' }, cookie: officialCookie,
      }),
      () => isolated.put('/api/sheet/category-result', {
        body: { year: CURRENT_YEAR, team_num: 991, category_id: 1, result: 'PASS' }, cookie: officialCookie,
      }),
    ];
    const inactiveStatuses = [];
    for (const request of inactiveRequests) inactiveStatuses.push((await request()).status);
    assert.deepEqual(inactiveStatuses, [409, 409, 409]);

    rawDb.exec('ALTER TABLE competition_team RENAME COLUMN active TO unavailable');
    const failedLookup = await isolated.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 992, item_id: 1, memo: 'memo' }, cookie: officialCookie,
    });
    assert.equal(failedLookup.status, 500);
    assert.doesNotMatch(await failedLookup.text(), /SQLITE|no such column/);
    rawDb.exec('ALTER TABLE competition_team RENAME COLUMN unavailable TO active');

    const missingUpdate = await isolated.put('/api/sheet/template/99991', {
      body: { name: 'missing' }, cookie: chiefCookie,
    });
    const missingDelete = await isolated.delete('/api/sheet/template/99992', { cookie: chiefCookie });
    assert.deepEqual([missingUpdate.status, missingDelete.status], [404, 404]);

    const logs = rawDb.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND action IN (
        'answer.update', 'memo.update', 'category_result.update',
        'template.update', 'template.delete'
      ) ORDER BY id
    `).all();
    assert.deepEqual(logs.map((row) => row.action), [
      'answer.update', 'memo.update', 'category_result.update',
      'memo.update', 'template.update', 'template.delete',
    ]);
    const details = logs.map((row) => JSON.parse(row.detail));
    for (const detail of details.slice(0, 3)) {
      assert.equal(detail.error, 'inactive_or_missing_team');
      assert.equal(detail.phase, 'canonical_team_lookup');
      assert.equal(detail.year, CURRENT_YEAR);
      assert.equal(detail.team_num, 991);
    }
    assert.match(details[3].error, /active/);
    assert.equal(details[3].phase, 'canonical_team_lookup');
    assert.deepEqual(details.slice(4).map((detail) => detail.error), [
      'template_not_found', 'template_not_found',
    ]);
  });
});

describe('Auth enforcement', () => {
  it('POST /api/sheet/template without auth returns 401', async () => {
    const res = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'NoAuth' },
    });
    assert.equal(res.status, 401);
  });

  it('PUT /api/sheet/answer without auth returns 401', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: 1, value: 'PASS' },
    });
    assert.equal(res.status, 401);
  });

  it('POST /api/sheet/template with official cookie returns 403 (chief required)', async () => {
    const res = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'OfficialTry' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 403);
  });
});
