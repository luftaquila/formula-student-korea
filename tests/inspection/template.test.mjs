import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  exportTemplate,
} from '../../competition/modules/inspection/web/src/utils/template-export.js';
import { startInspection, adminCookie, chiefCookie, officialCookie, createTemplateNode } from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();
const PREV_YEAR = CURRENT_YEAR - 1;

const fixture = useTestApp(startInspection, { perTest: true });
let client, db;
beforeEach(() => { ({ client, db } = fixture); });

describe('Template CRUD', () => {
  const createCategory = () => createTemplateNode(client, {
    year: CURRENT_YEAR, level: 'category', name: 'Mechanical',
  }, chiefCookie);
  const createSubcategory = async () => createTemplateNode(client, {
    year: CURRENT_YEAR, level: 'subcategory', parent_id: await createCategory(), name: 'Brakes',
  });
  const createGroup = async () => createTemplateNode(client, {
    year: CURRENT_YEAR, level: 'group', parent_id: await createSubcategory(), name: 'Brake Lines',
  });
  const createItem = async () => createTemplateNode(client, {
    year: CURRENT_YEAR, level: 'item', parent_id: await createGroup(), name: 'Brake fluid level', answer_type: 'passfail',
  });

  it('GET /api/sheet/template?year=CURRENT_YEAR returns empty array initially', async () => {
    const res = await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('POST /api/sheet/template creates category (requires chief)', async () => {
    await createCategory();
  });

  it('POST /api/sheet/template creates subcategory with parent_id', async () => {
    await createSubcategory();
  });

  it('POST /api/sheet/template creates group under subcategory', async () => {
    await createGroup();
  });

  it('POST /api/sheet/template creates item under group with answer_type', async () => {
    await createItem();
  });

  it('POST /api/sheet/template rejects missing required fields (400)', async () => {
    const res = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('GET /api/sheet/template?year=CURRENT_YEAR returns tree structure', async () => {
    await createItem();
    const res = await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const tree = await res.json();
    assert.ok(Array.isArray(tree));
    assert.equal(tree.length, 1);
    assert.equal(tree[0].name, 'Mechanical');
    assert.equal(tree[0].level, 'category');
    assert.ok(Array.isArray(tree[0].subcategories));
    assert.equal(tree[0].subcategories.length, 1);
    assert.equal(tree[0].subcategories[0].name, 'Brakes');
    assert.ok(Array.isArray(tree[0].subcategories[0].groups));
    assert.equal(tree[0].subcategories[0].groups.length, 1);
    assert.equal(tree[0].subcategories[0].groups[0].name, 'Brake Lines');
    assert.ok(Array.isArray(tree[0].subcategories[0].groups[0].items));
    assert.equal(tree[0].subcategories[0].groups[0].items.length, 1);
    assert.equal(tree[0].subcategories[0].groups[0].items[0].name, 'Brake fluid level');
  });

  it('GET /api/sheet/template rejects missing year (400)', async () => {
    const res = await client.get('/api/sheet/template', { cookie: officialCookie });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/template/:id updates category fields together', async () => {
    const categoryId = await createCategory();
    const res = await client.put(`/api/sheet/template/${categoryId}`, {
      body: { name: 'Mechanical Inspection', sort_order: 5 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const getRes = await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    const tree = await getRes.json();
    const category = tree.find(node => Number(node.id) === categoryId);
    assert.equal(category.name, 'Mechanical Inspection');
    assert.equal(category.sort_order, 5);
  });

  it('PUT /api/sheet/template/:id updates item fields together', async () => {
    const itemId = await createItem();
    const res = await client.put(`/api/sheet/template/${itemId}`, {
      body: { answer_type: 'number', remarks: 'Check carefully', unit: 'mm', pdf_include: 0 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const tree = await (await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie })).json();
    const item = tree
      .flatMap(category => category.subcategories)
      .flatMap(subcategory => subcategory.groups)
      .flatMap(group => group.items)
      .find(node => Number(node.id) === itemId);
    assert.equal(item.answer_type, 'number');
    assert.equal(item.remarks, 'Check carefully');
    assert.equal(item.unit, 'mm');
    assert.equal(item.pdf_include, 0);
  });

  it('PUT /api/sheet/template/:id rejects no fields (400)', async () => {
    const categoryId = await createCategory();
    const res = await client.put(`/api/sheet/template/${categoryId}`, {
      body: {},
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/template/:id returns 404 for non-existent', async () => {
    const res = await client.put('/api/sheet/template/99999', {
      body: { name: 'Ghost' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 404);
  });

  it('DELETE /api/sheet/template/:id deletes node (CASCADE)', async () => {
    // Create a throwaway category + subcategory, then delete the category
    const catRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'TempCat' },
      cookie: adminCookie,
    });
    const catData = await catRes.json();
    const tempCatId = Number(catData.id);

    const subRes = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: tempCatId, name: 'TempSub' },
      cookie: adminCookie,
    });
    const subData = await subRes.json();
    const tempSubId = Number(subData.id);

    // Delete parent → child should cascade
    const delRes = await client.delete(`/api/sheet/template/${tempCatId}`, { cookie: adminCookie });
    assert.equal(delRes.status, 200);

    const audit = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'template.delete' AND target = 'TempCat'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.deepEqual(JSON.parse(audit.detail), {
      year: CURRENT_YEAR,
      level: 'category',
      id: tempCatId,
    });

    // Verify child is gone too
    const tree = await (await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie })).json();
    const ids = [];
    for (const cat of tree) {
      ids.push(cat.id);
      for (const sub of cat.subcategories || []) ids.push(sub.id);
    }
    assert.ok(!ids.includes(tempCatId));
    assert.ok(!ids.includes(tempSubId));
  });

  it('DELETE /api/sheet/template/:id blocks previous year deletion', async () => {
    // Insert a previous-year node directly into the DB
    const info = db.prepare(
      "INSERT INTO sheet_template (year, level, name, sort_order) VALUES (?, 'category', 'OldCat', 0)"
    ).run(PREV_YEAR);
    const oldId = Number(info.lastInsertRowid);

    const res = await client.delete(`/api/sheet/template/${oldId}`, { cookie: adminCookie });
    assert.equal(res.status, 409);

    // Clean up
    db.prepare("DELETE FROM sheet_template WHERE id = ?").run(oldId);
  });

  it('DELETE /api/sheet/template/:id returns 404 for non-existent', async () => {
    const res = await client.delete('/api/sheet/template/99999', { cookie: adminCookie });
    assert.equal(res.status, 404);
  });
});

describe('Template Reorder', () => {
  it('POST /api/sheet/template/reorder reorders items', async () => {
    // Create two categories to reorder
    const r1 = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'ReorderA', sort_order: 0 },
      cookie: adminCookie,
    });
    const r2 = await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'ReorderB', sort_order: 1 },
      cookie: adminCookie,
    });
    const id1 = Number((await r1.json()).id);
    const id2 = Number((await r2.json()).id);

    const res = await client.post('/api/sheet/template/reorder', {
      body: { items: [{ id: id1, sort_order: 1 }, { id: id2, sort_order: 0 }] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);

    const tree = await (await client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie })).json();
    assert.deepEqual(
      tree.filter(node => ['ReorderA', 'ReorderB'].includes(node.name)).map(node => node.name),
      ['ReorderB', 'ReorderA']
    );

    // Clean up
    await client.delete(`/api/sheet/template/${id1}`, { cookie: adminCookie });
    await client.delete(`/api/sheet/template/${id2}`, { cookie: adminCookie });
  });

  it('POST /api/sheet/template/reorder rejects non-array (400)', async () => {
    const res = await client.post('/api/sheet/template/reorder', {
      body: { items: 'not-array' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/sheet/template/reorder rejects an empty array without throwing', async () => {
    const res = await client.post('/api/sheet/template/reorder', {
      body: { items: [] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /하나 이상의 항목/);
  });

  it('POST /api/sheet/template/reorder rejects invalid items (400)', async () => {
    const res = await client.post('/api/sheet/template/reorder', {
      body: { items: [{ id: 'abc', sort_order: 'xyz' }] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/sheet/template/reorder rejects >1000 items', async () => {
    const items = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, sort_order: i }));
    const res = await client.post('/api/sheet/template/reorder', {
      body: { items },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('rolls back the complete reorder when an id is missing or belongs to another sibling set', async () => {
    const parentA = Number((await (await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'AtomicParentA', sort_order: 20 },
      cookie: adminCookie,
    })).json()).id);
    const parentB = Number((await (await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'AtomicParentB', sort_order: 21 },
      cookie: adminCookie,
    })).json()).id);
    const childA = Number((await (await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: parentA, name: 'AtomicChildA', sort_order: 0 },
      cookie: adminCookie,
    })).json()).id);
    const childB = Number((await (await client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: parentB, name: 'AtomicChildB', sort_order: 0 },
      cookie: adminCookie,
    })).json()).id);
    try {
      const missing = await client.post('/api/sheet/template/reorder', {
        body: { items: [{ id: childA, sort_order: 9 }, { id: 999999, sort_order: 10 }] },
        cookie: adminCookie,
      });
      assert.equal(missing.status, 404);
      assert.equal(db.prepare('SELECT sort_order FROM sheet_template WHERE id = ?').get(childA).sort_order, 0);

      const mixed = await client.post('/api/sheet/template/reorder', {
        body: { items: [{ id: childA, sort_order: 7 }, { id: childB, sort_order: 8 }] },
        cookie: adminCookie,
      });
      assert.equal(mixed.status, 400);
      assert.deepEqual(
        db.prepare('SELECT id, sort_order FROM sheet_template WHERE id IN (?, ?) ORDER BY id').all(childA, childB),
        [{ id: childA, sort_order: 0 }, { id: childB, sort_order: 0 }],
      );

      const duplicate = await client.post('/api/sheet/template/reorder', {
        body: { items: [{ id: childA, sort_order: 1 }, { id: childA, sort_order: 2 }] },
        cookie: adminCookie,
      });
      assert.equal(duplicate.status, 400);
      assert.equal(db.prepare('SELECT sort_order FROM sheet_template WHERE id = ?').get(childA).sort_order, 0);

      const warnings = db.prepare(`
        SELECT detail FROM logs
        WHERE action = 'template.reorder' AND level = 'warn'
          AND id > (SELECT COALESCE(MAX(id), 0) - 10 FROM logs)
        ORDER BY id DESC LIMIT 3
      `).all().reverse().map((row) => JSON.parse(row.detail));
      assert.deepEqual(warnings.map((detail) => detail.reason_code || detail.error), [
        'missing_ids', 'mixed_siblings', '중복된 항목 id가 있습니다.',
      ]);
      assert.deepEqual(warnings[0].missing_ids, [999999]);
    } finally {
      await client.delete(`/api/sheet/template/${parentA}`, { cookie: adminCookie });
      await client.delete(`/api/sheet/template/${parentB}`, { cookie: adminCookie });
    }
  });
});

describe('Template Copy', () => {
  const SOURCE_YEAR = 2001;
  const TARGET_YEAR = 2002;

  beforeEach(() => createTemplateNode(client, {
    year: SOURCE_YEAR, level: 'category', name: 'CopyCat', pdf_include: 0,
  }));

  it('POST /api/sheet/template/copy copies template between years', async () => {
    const res = await client.post('/api/sheet/template/copy', {
      body: { from_year: SOURCE_YEAR, to_year: TARGET_YEAR },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), {
      from_year: SOURCE_YEAR,
      to_year: TARGET_YEAR,
      statuses: { verified: 0, needs_review: 0, no_direct_rule: 0 },
      reasons: {},
      catalog_required: false,
      catalog_available: false,
    });

    // Verify target has data
    const tree = await (await client.get(`/api/sheet/template?year=${TARGET_YEAR}`, { cookie: officialCookie })).json();
    assert.equal(tree.length, 1);
    assert.equal(tree[0].name, 'CopyCat');
    assert.equal(tree[0].pdf_include, 0);
  });

  it('POST /api/sheet/template/copy rejects if target year already has data (400)', async () => {
    await createTemplateNode(client, { year: TARGET_YEAR, level: 'category', name: 'Occupied' });
    const res = await client.post('/api/sheet/template/copy', {
      body: { from_year: SOURCE_YEAR, to_year: TARGET_YEAR },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/sheet/template/copy rejects if source year is empty (400)', async () => {
    const EMPTY_YEAR = 2003;
    const res = await client.post('/api/sheet/template/copy', {
      body: { from_year: EMPTY_YEAR, to_year: 2004 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('Template Import', () => {
  const IMPORT_YEAR = 2005;

  it('POST /api/sheet/template/import imports template from JSON', async () => {
    const template = [
      {
        name: 'ImportedCat',
        subcategories: [
          {
            name: 'ImportedSub',
            groups: [
              {
                name: 'ImportedGroup',
                items: [
                  { name: 'ImportedItem', answer_type: 'passfail' },
                ],
              },
            ],
          },
        ],
      },
    ];
    const res = await client.post('/api/sheet/template/import', {
      body: { year: IMPORT_YEAR, template },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);

    // Verify imported structure
    const tree = await (await client.get(`/api/sheet/template?year=${IMPORT_YEAR}`, { cookie: officialCookie })).json();
    assert.equal(tree.length, 1);
    assert.equal(tree[0].name, 'ImportedCat');
    assert.equal(tree[0].subcategories[0].name, 'ImportedSub');
    assert.equal(tree[0].subcategories[0].groups[0].name, 'ImportedGroup');
    assert.equal(tree[0].subcategories[0].groups[0].items[0].name, 'ImportedItem');
  });

  it('validates the complete import before replacing rows or answers', async () => {
    const send = template => client.post('/api/sheet/template/import', {
      body: { year: IMPORT_YEAR, template }, cookie: adminCookie,
    });
    const tree = [{ name: 'Cat', subcategories: [{ name: 'Sub', groups: [{ name: 'Group', items: [
      { name: 'Input', field_key: 'weight', answer_type: 'number' },
      { name: 'Legacy' },
    ] }] }] }];
    assert.equal((await send(tree)).status, 201);
    const rows = () => db.prepare('SELECT * FROM sheet_template WHERE year = ? ORDER BY id').all(IMPORT_YEAR);
    const original = rows();
    const item = original.find(row => row.field_key === 'weight');
    db.prepare("INSERT INTO sheet_answer (year, team_num, item_id, value, memo) VALUES (?, 1, ?, '42', 'KEEP')")
      .run(IMPORT_YEAR, item.id);
    for (const [label, corrupt] of [
      ['string exclusion', cat => { cat.excluded_types = 'EV'; }],
      ['mixed exclusions', cat => { cat.excluded_types = ['EV', false]; }],
      ['too many exclusions', cat => { cat.excluded_types = Array.from({ length: 51 }, (_, i) => String(i)); }],
      ['invalid level', cat => { cat.level = 'item'; }],
      ['missing name', cat => { delete cat.name; }],
      ['invalid children', cat => { cat.subcategories[0].groups = {}; }],
      ['wrong children', cat => { cat.groups = []; }],
      ['invalid pdf flag', cat => { cat.pdf_include = '0'; }],
      ['invalid nested item', (_, items) => { items.push(null); }],
      ['unknown type', (_, items) => { items[1].answer_type = 'unknown'; }],
      ['duplicate key', (_, items) => { items[1].field_key = 'weight'; }],
      ['blank key', (_, items) => { items[1].field_key = ''; }],
      ['invalid reference', (_, items) => { items[1].rule_refs = { status: 'verified', references: [] }; }],
      ['missing source', (_, items) => {
        items[0].calculation = { mode: 'computed', operation: 'sum', sources: ['missing'] };
      }],
    ]) {
      const copy = structuredClone(tree);
      corrupt(copy[0], copy[0].subcategories[0].groups[0].items);
      assert.equal((await send(copy)).status, 400, label);
      assert.deepEqual(rows(), original, label);
      assert.deepEqual(db.prepare('SELECT value, memo FROM sheet_answer WHERE item_id = ?').get(item.id),
        { value: '42', memo: 'KEEP' }, label);
    }
  });

  it('rejects invalid parent levels and parents in a different year on single-node writes', async () => {
    const parent = db.prepare("INSERT INTO sheet_template (year, level, name) VALUES (?, 'category', 'Parent')")
      .run(IMPORT_YEAR).lastInsertRowid;
    for (const [year, level] of [[IMPORT_YEAR, 'item'], [IMPORT_YEAR + 1, 'subcategory']]) {
      const response = await client.post('/api/sheet/template', {
        body: { name: 'child', level, parent_id: parent, year }, cookie: adminCookie,
      });
      assert.equal(response.status, 400);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sheet_template WHERE parent_id = ?').get(parent).n, 0);
  });

  it('round-trips export, full import and year copy with item keys, formulas, flags and exclusions', async () => {
    const target = 2012;
    const source = [{ name: 'Battery', pdf_include: 0, excluded_types: ['CV'], subcategories: [
      { name: 'Electrical', groups: [{ name: 'Data', items: [
        { name: 'Input', answer_type: 'number', field_key: 'input', pdf_include: 0, unit: 'kg',
          rule_refs: { status: 'no_direct_rule', references: [] } },
        { name: 'Output', answer_type: 'number', field_key: 'output',
          calculation: { mode: 'computed', operation: 'multiply', sources: ['input'], factor: 2 } },
      ] }] },
    ] }];
    const save = async template => {
      const response = await client.post('/api/sheet/template/import', {
        body: { year: IMPORT_YEAR, template }, cookie: adminCookie,
      });
      assert.equal(response.status, 201, await response.text());
    };
    const read = async year => exportTemplate(await (await client.get(
      `/api/sheet/template?year=${year}`, { cookie: officialCookie },
    )).json());
    await save(source);
    const exported = await read(IMPORT_YEAR);
    assert.equal(exported[0].subcategories[0].groups[0].items[0].pdf_include, 0);
    await save(exported);
    assert.deepEqual(await read(IMPORT_YEAR), exported);
    const copy = await client.post('/api/sheet/template/copy', {
      body: { from_year: IMPORT_YEAR, to_year: target }, cookie: adminCookie,
    });
    assert.equal(copy.status, 201);
    assert.deepEqual(await read(target), exported);
  });

  it('POST /api/sheet/template/import rejects missing fields (400)', async () => {
    const res = await client.post('/api/sheet/template/import', {
      body: { year: IMPORT_YEAR },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });
});
