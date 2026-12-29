import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useTestApp } from '../helpers/test-utils.mjs';
import { currentCompetitionYear } from '../../shared/common/competition-year.mjs';
import {
  startInspection,
  createTemplateGroup,
  createTemplateNode,
  adminCookie,
  officialCookie,
  secondOfficialCookie,
  unnamedOfficialCookie,
} from './fixture.mjs';

const CURRENT_YEAR = currentCompetitionYear();
const PREV_YEAR = CURRENT_YEAR - 1;

const fixture = useTestApp(startInspection, { perTest: true });
let client;
beforeEach(() => { client = fixture.client; });

describe('Answer CRUD', () => {
  let answerItemId;

  beforeEach(async () => {
    const group = await createTemplateGroup(client, CURRENT_YEAR, 'AnswerCat', 'AnswerSub', 'AnswerGrp');
    answerItemId = await group.addItem('AnswerItem', 'passfail');
  });

  it('PUT /api/sheet/answer upserts answer (requires official)', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: answerItemId, value: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    const saved = await res.json();
    assert.equal(saved.value, 'PASS');
    assert.equal(Object.hasOwn(saved, 'version'), false);
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.answers[answerItemId].value, 'PASS');
  });

  it('PUT /api/sheet/answer accepts N/A for a passfail item', async () => {
    const initial = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: answerItemId, value: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(initial.status, 200);
    const current = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    const res = await client.put('/api/sheet/answer', {
      body: {
        year: CURRENT_YEAR,
        team_num: 1,
        item_id: answerItemId,
        value: 'N/A',
        expectedValue: current.answers[answerItemId]?.value || '',
      },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).value, 'N/A');
  });

  it('PUT /api/sheet/answer validates passfail type (only PASS/FAIL/N/A/"")', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: answerItemId, value: 'INVALID' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/answer rejects missing fields (400)', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/answer rejects previous year (409)', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: PREV_YEAR, team_num: 1, item_id: answerItemId, value: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 409);
  });

  it('PUT /api/sheet/answer rejects non-existent item (400)', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: 99999, value: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/answer keeps audit metadata stable when value is unchanged', async () => {
    const first = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 99, item_id: answerItemId, value: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(first.status, 200);
    const firstData = await first.json();

    const res = await client.put('/api/sheet/answer', {
      body: {
        year: CURRENT_YEAR, team_num: 99, item_id: answerItemId, value: 'PASS', expectedValue: 'PASS',
      },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    const unchanged = await res.json();
    assert.deepEqual(unchanged, firstData);
  });

  it('PUT /api/sheet/answer rejects a stale expectedValue without persisting it', async () => {
    const first = await client.put('/api/sheet/answer', {
      body: {
        year: CURRENT_YEAR,
        team_num: 77,
        item_id: answerItemId,
        value: 'PASS',
        expectedValue: '',
        mutation_id: 'answer-v1',
      },
      cookie: officialCookie,
    });
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.equal(Object.hasOwn(firstData, 'version'), false);
    assert.equal(firstData.updated_by, 'Official');
    assert.equal(firstData.mutation_id, 'answer-v1');

    const staleSameValue = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 77, item_id: answerItemId, value: 'PASS', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(staleSameValue.status, 409);
    assert.equal((await staleSameValue.json()).code, 'INSPECTION_STALE_WRITE');

    const stale = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 77, item_id: answerItemId, value: 'FAIL', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(stale.status, 409);
    const staleData = await stale.json();
    assert.equal(staleData.code, 'INSPECTION_STALE_WRITE');
    assert.equal(staleData.current.value, 'PASS');

    const dataRes = await client.get(`/api/sheet/data/${CURRENT_YEAR}/77`, { cookie: officialCookie });
    const data = await dataRes.json();
    assert.equal(data.answers[answerItemId].value, 'PASS');
    assert.equal(Object.hasOwn(data.answers[answerItemId], 'answer_version'), false);
    assert.equal(data.answers[answerItemId].answer_updated_by, 'Official');
  });
});

describe('Memo', () => {
  let memoItemId;

  beforeEach(async () => {
    const group = await createTemplateGroup(client, CURRENT_YEAR, 'MemoCat', 'MemoSub', 'MemoGrp');
    memoItemId = await group.addItem('MemoItem', 'text');
  });

  it('PUT /api/sheet/memo upserts memo', async () => {
    const res = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 1, item_id: memoItemId, memo: 'Test memo text' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    const saved = await res.json();
    assert.equal(saved.memo, 'Test memo text');
    assert.equal(Object.hasOwn(saved, 'version'), false);
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.answers[memoItemId].memo, 'Test memo text');
  });

  it('PUT /api/sheet/memo rejects missing fields (400)', async () => {
    const res = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/memo rejects previous year (409)', async () => {
    const res = await client.put('/api/sheet/memo', {
      body: { year: PREV_YEAR, team_num: 1, item_id: memoItemId, memo: 'Old memo' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 409);
  });

  it('PUT /api/sheet/memo compares the last-read memo independently from the answer', async () => {
    const answerRes = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 78, item_id: memoItemId, value: 'answer', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(answerRes.status, 200);

    const first = await client.put('/api/sheet/memo', {
      body: {
        year: CURRENT_YEAR,
        team_num: 78,
        item_id: memoItemId,
        memo: '첫 메모',
        expectedMemo: '',
        mutation_id: 'memo-v1',
      },
      cookie: officialCookie,
    });
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.equal(Object.hasOwn(firstData, 'version'), false);
    assert.equal(firstData.updated_by, 'Official');

    const staleSameMemo = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 78, item_id: memoItemId, memo: '첫 메모', expectedMemo: '' },
      cookie: officialCookie,
    });
    assert.equal(staleSameMemo.status, 409);
    assert.equal((await staleSameMemo.json()).code, 'INSPECTION_STALE_WRITE');

    const unchanged = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 78, item_id: memoItemId, memo: '첫 메모', expectedMemo: '첫 메모' },
      cookie: officialCookie,
    });
    assert.equal(unchanged.status, 200);
    assert.equal(Object.hasOwn(await unchanged.json(), 'version'), false);

    const stale = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 78, item_id: memoItemId, memo: '오래된 수정', expectedMemo: '' },
      cookie: officialCookie,
    });
    assert.equal(stale.status, 409);
    const staleData = await stale.json();
    assert.equal(staleData.code, 'INSPECTION_STALE_WRITE');
    assert.equal(staleData.current.memo, '첫 메모');

    const dataRes = await client.get(`/api/sheet/data/${CURRENT_YEAR}/78`, { cookie: officialCookie });
    const data = await dataRes.json();
    assert.equal(data.answers[memoItemId].value, 'answer');
    assert.equal(data.answers[memoItemId].memo, '첫 메모');
    assert.equal(Object.hasOwn(data.answers[memoItemId], 'memo_version'), false);
    assert.equal(data.answers[memoItemId].memo_updated_by, 'Official');
  });
});

describe('Category Result', () => {
  let group, resultCategoryId, resultNonCategoryId, resultItemId, emptyCategoryId;

  beforeEach(async () => {
    group = await createTemplateGroup(client, CURRENT_YEAR, 'ResultCat', 'ResultSub', 'ResultGroup');
    resultCategoryId = group.categoryId;
    resultNonCategoryId = group.subcategoryId;
    resultItemId = await group.addItem('ResultItem', 'passfail');
    emptyCategoryId = await createTemplateNode(client, { year: CURRENT_YEAR, level: 'category', name: 'EmptyResultCat' });
  });

  it('PUT /api/sheet/category-result allows PASS only after every response is complete', async () => {
    const incomplete = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultCategoryId, result: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(incomplete.status, 409);
    assert.equal(await incomplete.text(), '모든 문항을 입력한 뒤 PASS할 수 있습니다.');

    const answer = await client.put('/api/sheet/answer', {
      body: {
        year: CURRENT_YEAR, team_num: 1, item_id: resultItemId, value: 'N/A', expectedValue: '',
      },
      cookie: officialCookie,
    });
    assert.equal(answer.status, 200);

    const completed = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultCategoryId, result: 'PASS',
        expectedResult: '', expectedAnswers: { [resultItemId]: 'N/A' } },
      cookie: officialCookie,
    });
    assert.equal(completed.status, 200);
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.results[resultCategoryId], 'PASS');

    const clearedAnswer = await client.put('/api/sheet/answer', {
      body: {
        year: CURRENT_YEAR, team_num: 1, item_id: resultItemId, value: '', expectedValue: 'N/A',
      },
      cookie: officialCookie,
    });
    assert.equal(clearedAnswer.status, 200);
    const clearedResult = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultCategoryId, result: '' },
      cookie: officialCookie,
    });
    assert.equal(clearedResult.status, 200);
  });

  it('requires a fresh review of both the answers and the category result before PASS', async () => {
    const other = await group.addItem('Other', 'passfail');
    const put = (path, body) => client.put('/api/sheet/' + path, {
      body: { year: CURRENT_YEAR, team_num: 1, ...body }, cookie: officialCookie,
    });
    const decide = (result, review) => put('category-result', { category_id: resultCategoryId, result, ...review });
    const review = { expectedResult: '', expectedAnswers: { [resultItemId]: 'PASS', [other]: 'PASS' } };
    assert.equal((await put('answer', { item_id: other, value: 'PASS' })).status, 200);
    assert.equal((await put('answer', { item_id: other, expectedValue: 'PASS', value: 'FAIL' })).status, 200);
    assert.equal((await decide('FAIL')).status, 200);
    assert.equal((await put('answer', { item_id: resultItemId, value: 'PASS' })).status, 200);
    assert.equal((await decide('PASS', review)).status, 409);
    assert.equal((await decide('PASS')).status, 409);
    assert.equal((await decide('PASS', { ...review, expectedResult: 'FAIL' })).status, 409);
    review.expectedAnswers[other] = 'FAIL';
    assert.equal((await decide('PASS', review)).status, 409);
    assert.equal((await decide('PASS', { ...review, expectedResult: 'FAIL' })).status, 200);
  });

  it('PUT /api/sheet/category-result allows FAIL while responses are incomplete', async () => {
    const res = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultCategoryId, result: 'FAIL' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/1`, { cookie: officialCookie })).json();
    assert.equal(data.results[resultCategoryId], 'FAIL');
  });

  it('PUT /api/sheet/category-result allows PASS for a category without response items', async () => {
    const res = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: emptyCategoryId, result: 'PASS',
        expectedResult: '', expectedAnswers: {} },
      cookie: officialCookie,
    });
    assert.equal(res.status, 200);
  });

  it('PUT /api/sheet/category-result validates result values (PASS/FAIL/"")', async () => {
    const res = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultCategoryId, result: 'INVALID' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });

  it('PUT /api/sheet/category-result rejects non-category (400)', async () => {
    const res = await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: resultNonCategoryId, result: 'PASS' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 400);
  });
});

describe('Automatic inspectors', () => {
  let inspectorCategoryId, answerItemId, memoItemId;

  beforeEach(async () => {
    const group = await createTemplateGroup(client, CURRENT_YEAR, 'InspectorCat', 'InspectorSub', 'InspectorGroup');
    inspectorCategoryId = group.categoryId;
    answerItemId = await group.addItem('InspectorAnswer', 'passfail');
    memoItemId = await group.addItem('InspectorMemo', 'text');
  });

  it('removes the manual inspector mutation endpoint', async () => {
    const res = await client.put('/api/sheet/inspector', {
      body: { year: CURRENT_YEAR, team_num: 1, category_id: inspectorCategoryId, inspector: 'John' },
      cookie: officialCookie,
    });
    assert.equal(res.status, 404);
  });

  async function recordBothEditors() {
    const answerRes = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 82, item_id: answerItemId, value: 'PASS', expectedValue: '' },
      cookie: officialCookie,
    });
    assert.equal(answerRes.status, 200);
    const memoRes = await client.put('/api/sheet/memo', {
      body: { year: CURRENT_YEAR, team_num: 82, item_id: memoItemId, memo: 'reviewed', expectedMemo: '' },
      cookie: secondOfficialCookie,
    });
    assert.equal(memoRes.status, 200);
  }

  it('collects every real-name editor and keeps answer and memo metadata independent', async () => {
    await recordBothEditors();
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/82`, {
      cookie: officialCookie,
    })).json();
    assert.deepEqual(data.inspectors[inspectorCategoryId], ['Official', 'Second Official']);
    assert.equal(data.answers[answerItemId].answer_updated_by, 'Official');
    assert.match(data.answers[answerItemId].answer_updated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(data.answers[memoItemId].memo_updated_by, 'Second Official');
    assert.match(data.answers[memoItemId].memo_updated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(data.answers[answerItemId].memo_updated_by, null);
    assert.equal(data.answers[memoItemId].answer_updated_by, null);
  });

  it('does not add an account when an identical value causes no mutation', async () => {
    await recordBothEditors();
    const unchanged = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 82, item_id: answerItemId, value: 'PASS', expectedValue: 'PASS' },
      cookie: adminCookie,
    });
    assert.equal(unchanged.status, 200);
    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/82`, {
      cookie: officialCookie,
    })).json();
    assert.deepEqual(data.inspectors[inspectorCategoryId], ['Official', 'Second Official']);
  });

  it('rejects a real mutation when the authenticated account has no real name', async () => {
    const res = await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 83, item_id: answerItemId, value: 'PASS', expectedValue: '' },
      cookie: unnamedOfficialCookie,
    });
    assert.equal(res.status, 409);
    assert.match(await res.text(), /계정 실명/);

    const data = await (await client.get(`/api/sheet/data/${CURRENT_YEAR}/83`, {
      cookie: officialCookie,
    })).json();
    assert.equal(data.answers[answerItemId], undefined);
    assert.equal(data.inspectors[inspectorCategoryId], undefined);
  });
});

describe('Data Queries', () => {
  let dataCategoryId, dataItemId;

  beforeEach(async () => {
    const group = await createTemplateGroup(client, CURRENT_YEAR, 'DataCat', 'DataSub', 'DataGrp');
    dataCategoryId = group.categoryId;
    dataItemId = await group.addItem('DataItem', 'passfail');

    // Populating an answer also records the authenticated editor as inspector.
    await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 10, item_id: dataItemId, value: 'PASS' },
      cookie: officialCookie,
    });
    await client.put('/api/sheet/category-result', {
      body: { year: CURRENT_YEAR, team_num: 10, category_id: dataCategoryId, result: 'PASS',
        expectedResult: '', expectedAnswers: { [dataItemId]: 'PASS' } },
      cookie: officialCookie,
    });
  });

  it('GET /api/sheet/data/:year/:num returns answers, results, inspectors', async () => {
    const res = await client.get(`/api/sheet/data/${CURRENT_YEAR}/10`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.answers);
    assert.ok(data.results);
    assert.ok(data.inspectors);
    assert.equal(data.answers[dataItemId].value, 'PASS');
    assert.equal(data.results[dataCategoryId], 'PASS');
    assert.deepEqual(data.inspectors[dataCategoryId], ['Official']);
  });

  it('GET /api/sheet/summary returns team summaries', async () => {
    const res = await client.get(`/api/sheet/summary?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.categories);
    assert.ok(Array.isArray(data.categories));
    assert.ok(data.teams);
    assert.ok(data.teams[10]);
    assert.equal(data.teams[10].results[dataCategoryId], 'PASS');
    assert.deepEqual(data.teams[10].inspectors[dataCategoryId], ['Official']);
  });

  it('GET /api/sheet/bulk-answers returns bulk answers for item_ids', async () => {
    const res = await client.get(`/api/sheet/bulk-answers?year=${CURRENT_YEAR}&item_ids=${dataItemId}`, { cookie: officialCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data[10]);
    assert.equal(data[10][dataItemId], 'PASS');
  });
});

describe('Bulk answers filtering', () => {
  let filterItem1, filterItem2, filterItem3;

  beforeEach(async () => {
    const group = await createTemplateGroup(client, CURRENT_YEAR, 'FilterCat', 'FilterSub', 'FilterGrp');
    filterItem1 = await group.addItem('F1', 'text');
    filterItem2 = await group.addItem('F2', 'text');
    filterItem3 = await group.addItem('F3', 'text');

    // Set answers for team 20
    await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 20, item_id: filterItem1, value: 'val1' },
      cookie: officialCookie,
    });
    await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 20, item_id: filterItem2, value: 'val2' },
      cookie: officialCookie,
    });
    await client.put('/api/sheet/answer', {
      body: { year: CURRENT_YEAR, team_num: 20, item_id: filterItem3, value: 'val3' },
      cookie: officialCookie,
    });
  });

  it('returns only requested item_ids', async () => {
    const res = await client.get(
      `/api/sheet/bulk-answers?year=${CURRENT_YEAR}&item_ids=${filterItem1},${filterItem3}`,
      { cookie: officialCookie },
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data[20]);
    assert.equal(data[20][filterItem1], 'val1');
    assert.equal(data[20][filterItem3], 'val3');
    assert.equal(data[20][filterItem2], undefined, 'should not include unrequested item');
  });

  it('rejects missing item_ids parameter', async () => {
    const res = await client.get(`/api/sheet/bulk-answers?year=${CURRENT_YEAR}`, { cookie: officialCookie });
    assert.equal(res.status, 400);
  });

  it('rejects missing year parameter', async () => {
    const res = await client.get(`/api/sheet/bulk-answers?item_ids=${filterItem1}`, { cookie: officialCookie });
    assert.equal(res.status, 400);
  });
});
