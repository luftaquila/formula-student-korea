import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startInspection,
  createTemplateGroup,
  adminCookie,
  managedNameAdminCookie,
  unnamedAdminCookie,
  officialCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();

describe('Configurable calculated fields', () => {
  const fixture = useTestApp(startInspection);
  const CALC_YEAR = CURRENT_YEAR;
  const COPY_YEAR = 2008;
  const IMPORT_YEAR = 2009;
  let groupId, sourceId, sourceKey, computedId, computedKey;

  before(async () => {
    ({ groupId } = await createTemplateGroup(fixture.client, CALC_YEAR, 'Calculated fields', 'Electrical', 'IMD'));
    const source = await fixture.client.post('/api/sheet/template', {
      body: { year: CALC_YEAR, level: 'item', parent_id: groupId, name: 'Current voltage', answer_type: 'number' },
      cookie: adminCookie,
    });
    const sourceBody = await source.json();
    sourceId = Number(sourceBody.id);
    sourceKey = sourceBody.field_key;

    const response = await fixture.client.post('/api/sheet/template', {
      body: {
        year: CALC_YEAR,
        level: 'item',
        parent_id: groupId,
        name: 'IMD test resistance',
        answer_type: 'number',
        calculation: { mode: 'computed', operation: 'multiply', sources: [sourceKey], factor: 250, precision: 2 },
      },
      cookie: adminCookie,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    computedId = Number(body.id);
    computedKey = body.field_key;
  });

  it('creates and returns a computed field configuration', async () => {
    const tree = await (await fixture.client.get(`/api/sheet/template?year=${CALC_YEAR}`, { cookie: officialCookie })).json();
    const target = tree[0].subcategories[0].groups[0].items.find(item => item.id === computedId);
    assert.deepEqual(target.calculation, {
      mode: 'computed', operation: 'multiply', sources: [sourceKey], precision: 2, factor: 250,
    });
  });

  it('rejects direct answers for computed fields but accepts source answers', async () => {
    const sourceResponse = await fixture.client.put('/api/sheet/answer', {
      body: { year: CALC_YEAR, team_num: 1, item_id: sourceId, value: '421.5', expectedValue: '' }, cookie: officialCookie,
    });
    assert.equal(sourceResponse.status, 200);

    const targetResponse = await fixture.client.put('/api/sheet/answer', {
      body: { year: CALC_YEAR, team_num: 1, item_id: computedId, value: '105375' }, cookie: officialCookie,
    });
    assert.equal(targetResponse.status, 400);
    assert.match(await targetResponse.text(), /자동 계산 문항/);
  });

  it('shows a suggestion while preserving a manually measured answer', async () => {
    const response = await fixture.client.post('/api/sheet/template', {
      body: {
        year: CALC_YEAR,
        level: 'item',
        parent_id: groupId,
        name: 'TSMP resistance',
        answer_type: 'number',
        calculation: {
          mode: 'suggestion', operation: 'range_lookup', sources: [sourceKey], precision: 0,
          ranges: [{ max: 200, value: 5 }, { max: 400, value: 10 }, { max: 600, value: 15 }],
        },
      },
      cookie: adminCookie,
    });
    assert.equal(response.status, 200);
    const suggestionId = Number((await response.json()).id);

    const answer = await fixture.client.put('/api/sheet/answer', {
      body: { year: CALC_YEAR, team_num: 1, item_id: suggestionId, value: '10.4', expectedValue: '' }, cookie: officialCookie,
    });
    assert.equal(answer.status, 200);
    const data = await (await fixture.client.get(`/api/sheet/data/${CALC_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.answers[suggestionId].value, '10.4');
  });

  it('rejects cyclic links and deleting a referenced source', async () => {
    const cycle = await fixture.client.put(`/api/sheet/template/${sourceId}`, {
      body: { calculation: { mode: 'computed', operation: 'sum', sources: [computedKey], precision: 2 } },
      cookie: adminCookie,
    });
    assert.equal(cycle.status, 400);
    assert.match(await cycle.text(), /순환 참조/);

    const remove = await fixture.client.delete(`/api/sheet/template/${sourceId}`, { cookie: adminCookie });
    assert.equal(remove.status, 400);
    assert.match(await remove.text(), /원본 문항/);
  });

  it('preserves field keys and calculation metadata when copying a year', async () => {
    const copy = await fixture.client.post('/api/sheet/template/copy', {
      body: { from_year: CALC_YEAR, to_year: COPY_YEAR }, cookie: adminCookie,
    });
    assert.equal(copy.status, 201);
    const tree = await (await fixture.client.get(`/api/sheet/template?year=${COPY_YEAR}`, { cookie: officialCookie })).json();
    const items = tree[0].subcategories[0].groups[0].items;
    assert.ok(items.some(item => item.field_key === sourceKey));
    assert.equal(items.find(item => item.field_key === computedKey).calculation.sources[0], sourceKey);
  });

  it('round-trips calculation metadata through JSON import', async () => {
    const importTemplate = [{
      name: 'Import', subcategories: [{ name: 'Sub', groups: [{ name: 'Group', items: [
        { name: 'Source', answer_type: 'number', field_key: 'import-source' },
        {
          name: 'Recommendation', answer_type: 'number', field_key: 'import-target',
          calculation: { mode: 'suggestion', operation: 'multiply', sources: ['import-source'], factor: 2, precision: 1 },
        },
      ] }] }],
    }];
    const response = await fixture.client.post('/api/sheet/template/import', {
      body: { year: IMPORT_YEAR, template: importTemplate }, cookie: adminCookie,
    });
    assert.equal(response.status, 201);
    const tree = await (await fixture.client.get(`/api/sheet/template?year=${IMPORT_YEAR}`, { cookie: officialCookie })).json();
    const target = tree[0].subcategories[0].groups[0].items[1];
    assert.equal(target.field_key, 'import-target');
    assert.deepEqual(target.calculation.sources, ['import-source']);
  });
});

describe('Category excluded_types', () => {
  const fixture = useTestApp(startInspection);
  const VT_YEAR = 2006;

  async function createCategory(name, body = {}) {
    const res = await fixture.client.post('/api/sheet/template', {
      body: { year: VT_YEAR, level: 'category', name, ...body },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    return Number((await res.json()).id);
  }

  async function getTree(year = VT_YEAR) {
    return (await fixture.client.get(`/api/sheet/template?year=${year}`, { cookie: officialCookie })).json();
  }

  it('defaults to an empty array so a new category shows for every type', async () => {
    const id = await createCategory('DefaultVisible');
    const cat = (await getTree()).find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, []);
  });

  it('POST accepts excluded_types and GET returns it as an array', async () => {
    const id = await createCategory('EFormulaOnly', { excluded_types: ['C-Formula'] });
    const cat = (await getTree()).find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, ['C-Formula']);
  });

  it('POST rejects a non-array excluded_types (400)', async () => {
    const res = await fixture.client.post('/api/sheet/template', {
      body: { year: VT_YEAR, level: 'category', name: 'BadTypes', excluded_types: 'C-Formula' },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT replaces excluded_types, trimming and de-duplicating names', async () => {
    const id = await createCategory('Updatable');
    const res = await fixture.client.put(`/api/sheet/template/${id}`, {
      body: { excluded_types: [' C-Formula ', 'C-Formula', 'E-Formula', ''] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const cat = (await getTree()).find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, ['C-Formula', 'E-Formula']);
  });

  it('PUT with an empty array clears the exclusions', async () => {
    const id = await createCategory('Clearable', { excluded_types: ['C-Formula'] });
    const res = await fixture.client.put(`/api/sheet/template/${id}`, {
      body: { excluded_types: [] },
      cookie: adminCookie,
    });
    assert.equal(res.status, 200);
    const cat = (await getTree()).find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, []);
  });

  it('PUT rejects a non-array excluded_types (400)', async () => {
    const id = await createCategory('RejectUpdate');
    const res = await fixture.client.put(`/api/sheet/template/${id}`, {
      body: { excluded_types: { 'C-Formula': true } },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT rejects more than 50 excluded types (400)', async () => {
    const id = await createCategory('TooManyTypes');
    const res = await fixture.client.put(`/api/sheet/template/${id}`, {
      body: { excluded_types: Array.from({ length: 51 }, (_, i) => `Type${i}`) },
      cookie: adminCookie,
    });
    assert.equal(res.status, 400);
  });

  it('non-category levels report an empty array rather than the raw stored value', async () => {
    const catId = await createCategory('WithChildren');
    const subRes = await fixture.client.post('/api/sheet/template', {
      body: { year: VT_YEAR, level: 'subcategory', parent_id: catId, name: 'ChildSub' },
      cookie: adminCookie,
    });
    assert.equal(subRes.status, 200);
    const cat = (await getTree()).find(c => c.id === catId);
    assert.deepEqual(cat.subcategories[0].excluded_types, []);
  });

  it('a corrupted stored value degrades to "shown for every type"', async () => {
    const id = await createCategory('CorruptedValue');
    fixture.db.prepare("UPDATE sheet_template SET excluded_types = ? WHERE id = ?").run('not json', id);
    const cat = (await getTree()).find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, []);
  });

  it('GET /api/sheet/summary exposes excluded_types per category', async () => {
    const id = await createCategory('SummaryCat', { excluded_types: ['C-Formula'] });
    const res = await fixture.client.get(`/api/sheet/summary?year=${VT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    const cat = data.categories.find(c => c.id === id);
    assert.deepEqual(cat.excluded_types, ['C-Formula']);
  });

  it('cross-year copy carries excluded_types over (names, not ids)', async () => {
    await createCategory('CopyExcluded', { excluded_types: ['C-Formula'] });
    const res = await fixture.client.post('/api/sheet/template/copy', {
      body: { from_year: VT_YEAR, to_year: VT_YEAR + 1 },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
    const copied = (await getTree(VT_YEAR + 1)).find(c => c.name === 'CopyExcluded');
    assert.deepEqual(copied.excluded_types, ['C-Formula']);
  });

  it('JSON import restores excluded_types', async () => {
    const res = await fixture.client.post('/api/sheet/template/import', {
      body: {
        year: VT_YEAR,
        template: [{ name: 'ImportedTyped', excluded_types: ['E-Formula'], subcategories: [] }],
      },
      cookie: adminCookie,
    });
    assert.equal(res.status, 201);
    const tree = await getTree();
    assert.equal(tree.length, 1);
    assert.deepEqual(tree[0].excluded_types, ['E-Formula']);
  });
});

describe('Number and Text answer types', () => {
  const fixture = useTestApp(startInspection);
  let numberItemId, textItemId;

  before(async () => {
    const catRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'TypeTestCat' },
      cookie: adminCookie,
    });
    const catId = Number((await catRes.json()).id);
    const subRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: catId, name: 'TypeTestSub' },
      cookie: adminCookie,
    });
    const subId = Number((await subRes.json()).id);
    const grpRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'group', parent_id: subId, name: 'TypeTestGrp' },
      cookie: adminCookie,
    });
    const grpId = Number((await grpRes.json()).id);
    const numRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'NumItem', answer_type: 'number' },
      cookie: adminCookie,
    });
    numberItemId = Number((await numRes.json()).id);
    const txtRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'TxtItem', answer_type: 'text' },
      cookie: adminCookie,
    });
    textItemId = Number((await txtRes.json()).id);
  });

  it('stores numeric, cleared, and text values through their full transitions', async () => {
    let res = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: numberItemId, value: '42.5', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).value, '42.5');

    let data = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.answers[numberItemId].value, '42.5');

    res = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: numberItemId, value: '', expectedValue: '42.5' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).value, '');

    res = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: textItemId, value: 'Some text answer', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).value, 'Some text answer');

    data = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.answers[numberItemId].value, '');
    assert.equal(data.answers[textItemId].value, 'Some text answer');
  });
});

describe('Counter and Stopwatch field types', () => {
  const fixture = useTestApp(startInspection);
  let counterItemId, stopwatchItemId;

  before(async () => {
    const catRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'UtilityFieldCat' },
      cookie: adminCookie,
    });
    const catId = Number((await catRes.json()).id);
    const subRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: catId, name: 'UtilityFieldSub' },
      cookie: adminCookie,
    });
    const subId = Number((await subRes.json()).id);
    const grpRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'group', parent_id: subId, name: 'UtilityFieldGrp' },
      cookie: adminCookie,
    });
    const grpId = Number((await grpRes.json()).id);
    const counterRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'Brake attempts', answer_type: 'counter' },
      cookie: adminCookie,
    });
    assert.equal(counterRes.status, 200);
    counterItemId = Number((await counterRes.json()).id);
    const stopwatchRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'Rain test timer', answer_type: 'stopwatch' },
      cookie: adminCookie,
    });
    assert.equal(stopwatchRes.status, 200);
    stopwatchItemId = Number((await stopwatchRes.json()).id);
  });

  it('returns both new field types in the template tree', async () => {
    const res = await fixture.client.get(`/api/sheet/template?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const tree = await res.json();
    const category = tree.find(cat => cat.name === 'UtilityFieldCat');
    const items = category.subcategories[0].groups[0].items;
    assert.deepEqual(items.map(item => item.answer_type), ['counter', 'stopwatch']);
  });

  it('stores non-negative integer counter values', async () => {
    const res = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: counterItemId, value: '3' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);

    const dataRes = await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie });
    const data = await dataRes.json();
    assert.equal(data.answers[counterItemId].value, '3');
  });

  it('rejects negative, fractional, and non-numeric counter values', async () => {
    for (const value of ['-1', '1.5', 'one']) {
      const res = await fixture.client.put('/api/sheet/answer', {
        body: { year: CURRENT_YEAR, team_num: 1, item_id: counterItemId, value },
        cookie: officialCookie,
      });
      assert.equal(res.status, 400);
    }
  });

  it('does not accept an answer for a stopwatch field', async () => {
    const res = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: stopwatchItemId, value: '12.3' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /응답을 저장하지 않습니다/);
  });
});

describe('Answer cleanup when utility field types change', () => {
  const fixture = useTestApp(startInspection);
  let counterTransitionItemId, stopwatchTransitionItemId;

  before(async () => {
    const catRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'category', name: 'UtilityTransitionCat' },
      cookie: adminCookie,
    });
    const catId = Number((await catRes.json()).id);
    const subRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'subcategory', parent_id: catId, name: 'UtilityTransitionSub' },
      cookie: adminCookie,
    });
    const subId = Number((await subRes.json()).id);
    const grpRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'group', parent_id: subId, name: 'UtilityTransitionGrp' },
      cookie: adminCookie,
    });
    const grpId = Number((await grpRes.json()).id);
    const counterRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'Counter transition', answer_type: 'text' },
      cookie: adminCookie,
    });
    counterTransitionItemId = Number((await counterRes.json()).id);
    const stopwatchRes = await fixture.client.post('/api/sheet/template', {
      body: { year: CURRENT_YEAR, level: 'item', parent_id: grpId, name: 'Stopwatch transition', answer_type: 'text' },
      cookie: adminCookie,
    });
    stopwatchTransitionItemId = Number((await stopwatchRes.json()).id);
  });

  it('normalizes compatible counter values and clears incompatible values without deleting memos', async () => {
    for (const [teamNum, value, memo] of [
      [501, '0007', 'leading-zero memo'],
      [502, 'not-a-number', 'invalid-value memo'],
    ]) {
      const answerRes = await fixture.client.put('/api/sheet/answer', {
        body: { year: CURRENT_YEAR, team_num: teamNum, item_id: counterTransitionItemId, value },
        cookie: officialCookie,
      });
      assert.equal(answerRes.status, 200);
      const memoRes = await fixture.client.put('/api/sheet/memo', {
        body: { year: CURRENT_YEAR, team_num: teamNum, item_id: counterTransitionItemId, memo },
        cookie: officialCookie,
      });
      assert.equal(memoRes.status, 200);
    }

    const updateRes = await fixture.client.put(`/api/sheet/template/${counterTransitionItemId}`, {
      body: { answer_type: 'counter' },
      cookie: managedNameAdminCookie,
    });
    assert.equal(updateRes.status, 200);

    const normalized = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/501`, { cookie: officialCookie })).json();
    assert.equal(normalized.answers[counterTransitionItemId].value, '7');
    assert.equal(normalized.answers[counterTransitionItemId].memo, 'leading-zero memo');
    assert.equal(normalized.answers[counterTransitionItemId].answer_updated_by, 'Managed Admin');
    assert.equal(Object.hasOwn(normalized.answers[counterTransitionItemId], 'answer_version'), false);

    const cleared = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/502`, { cookie: officialCookie })).json();
    assert.equal(cleared.answers[counterTransitionItemId].value, '');
    assert.equal(cleared.answers[counterTransitionItemId].memo, 'invalid-value memo');
    assert.equal(cleared.answers[counterTransitionItemId].answer_updated_by, 'Managed Admin');
    assert.equal(Object.hasOwn(cleared.answers[counterTransitionItemId], 'answer_version'), false);
  });

  it('clears stopwatch answers permanently while preserving memos', async () => {
    const answerRes = await fixture.client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 503, item_id: stopwatchTransitionItemId, value: 'old response' },
      cookie: officialCookie,
    });
    assert.equal(answerRes.status, 200);
    const memoRes = await fixture.client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 503, item_id: stopwatchTransitionItemId, memo: 'keep this memo' },
      cookie: officialCookie,
    });
    assert.equal(memoRes.status, 200);

    const unnamedRes = await fixture.client.put(`/api/sheet/template/${stopwatchTransitionItemId}`, {
      body: { answer_type: 'stopwatch' },
      cookie: unnamedAdminCookie,
    });
    assert.equal(unnamedRes.status, 409);
    assert.match(await unnamedRes.text(), /계정 실명/);

    const unchanged = fixture.db.prepare(
      'SELECT answer_type FROM sheet_template WHERE id = ?'
    ).get(stopwatchTransitionItemId);
    assert.equal(unchanged.answer_type, 'text');

    const stopwatchRes = await fixture.client.put(`/api/sheet/template/${stopwatchTransitionItemId}`, {
      body: { answer_type: 'stopwatch' },
      cookie: adminCookie,
    });
    assert.equal(stopwatchRes.status, 200);

    let data = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/503`, { cookie: officialCookie })).json();
    assert.equal(data.answers[stopwatchTransitionItemId].value, '');
    assert.equal(data.answers[stopwatchTransitionItemId].memo, 'keep this memo');
    assert.equal(Object.hasOwn(data.answers[stopwatchTransitionItemId], 'answer_version'), false);

    const textRes = await fixture.client.put(`/api/sheet/template/${stopwatchTransitionItemId}`, {
      body: { answer_type: 'text' },
      cookie: adminCookie,
    });
    assert.equal(textRes.status, 200);
    data = await (await fixture.client.get(`/api/sheet/data/${CURRENT_YEAR}/503`, { cookie: officialCookie })).json();
    assert.equal(data.answers[stopwatchTransitionItemId].value, '');
    assert.equal(data.answers[stopwatchTransitionItemId].memo, 'keep this memo');
  });
});
