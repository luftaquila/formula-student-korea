import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getChecktableConfig,
  hasCheckedChecktableCell,
  nextCounterValue,
  normalizeCounterInput,
  normalizeMemo,
  formatStopwatchElapsed,
  isResponseItem,
  getInspectionItemState,
  buildInspectionStatusMap,
  isPdfItem,
  isMultiSourceCalculation,
  calculationForMode,
  calculationSourcesForOperation,
} from '../../competition/modules/inspection/web/src/utils/sheet-helpers.js';

const item = {
  remarks: JSON.stringify({
    rows: ['First row'],
    columns: ['First column'],
  }),
};

describe('Check-table completion', () => {
  it('accepts a checked cell that exists in the current configuration', () => {
    assert.equal(hasCheckedChecktableCell(item, { '0_0': '1' }), true);
  });

  it('ignores checked cells removed from the current configuration', () => {
    assert.equal(hasCheckedChecktableCell(item, { '1_1': '1', '99_99': '1' }), false);
  });

  it('accepts one current checked cell when stale values are also stored', () => {
    assert.equal(hasCheckedChecktableCell(item, { '0_0': '1', '1_1': '1' }), true);
  });
});

describe('Check-table configuration', () => {
  it('normalizes a non-array row value while preserving valid columns', () => {
    const malformedItem = {
      remarks: JSON.stringify({ rows: 'not-an-array', columns: ['First column'] }),
    };
    const config = getChecktableConfig(malformedItem);

    assert.deepEqual(config, { rows: [], columns: ['First column'] });
    assert.equal(hasCheckedChecktableCell(malformedItem, { '0_0': '1' }), false);
  });

  it('normalizes a non-array column value while preserving valid rows', () => {
    const config = getChecktableConfig({
      remarks: JSON.stringify({ rows: ['First row'], columns: { first: 'First column' } }),
    });

    assert.deepEqual(config, { rows: ['First row'], columns: [] });
  });

  it('returns an empty configuration for malformed JSON', () => {
    assert.deepEqual(getChecktableConfig({ remarks: '{' }), { rows: [], columns: [] });
  });
});

describe('Counter values', () => {
  it('increments an empty value from zero', () => {
    assert.equal(nextCounterValue('', 1), '1');
  });

  it('does not decrement below zero', () => {
    assert.equal(nextCounterValue('0', -1), '0');
  });

  it('normalizes malformed and fractional values', () => {
    assert.equal(nextCounterValue('invalid', 1), '1');
    assert.equal(nextCounterValue('2.9', 1), '3');
  });

  it('accepts direct non-negative integer input and removes leading zeros', () => {
    assert.equal(normalizeCounterInput('12'), '12');
    assert.equal(normalizeCounterInput('0012'), '12');
    assert.equal(normalizeCounterInput(''), '');
  });

  it('rejects negative, fractional, and non-numeric direct input', () => {
    assert.equal(normalizeCounterInput('-1'), null);
    assert.equal(normalizeCounterInput('1.5'), null);
    assert.equal(normalizeCounterInput('one'), null);
  });
});

describe('Memo normalization', () => {
  it('treats empty and whitespace-only memos as empty', () => {
    assert.equal(normalizeMemo(''), '');
    assert.equal(normalizeMemo(' \n\t '), '');
    assert.equal(normalizeMemo(null), '');
  });

  it('preserves whitespace in memos that contain visible content', () => {
    assert.equal(normalizeMemo('  inspection note\n'), '  inspection note\n');
  });
});

describe('Stopwatch display', () => {
  it('formats all milliseconds without an hour for short durations', () => {
    assert.equal(formatStopwatchElapsed(62_349), '01:02.349');
  });

  it('includes hours for long durations', () => {
    assert.equal(formatStopwatchElapsed(3_661_999), '01:01:01.999');
  });

  it('normalizes invalid or negative durations to zero', () => {
    assert.equal(formatStopwatchElapsed(-100), '00:00.000');
    assert.equal(formatStopwatchElapsed('invalid'), '00:00.000');
  });
});

describe('Non-response field rules', () => {
  const stopwatch = { answer_type: 'stopwatch' };

  it('excludes stopwatches from response completion', () => {
    assert.equal(isResponseItem(stopwatch), false);
    assert.equal(isResponseItem({ answer_type: 'number', calculation: { mode: 'computed' } }), false);
    assert.equal(isResponseItem({ answer_type: 'number', calculation: { mode: 'suggestion' } }), true);
    assert.equal(isResponseItem({ answer_type: 'counter' }), true);
  });

  it('excludes stopwatches but keeps counters in PDF output', () => {
    assert.equal(isPdfItem(stopwatch), false);
    assert.equal(isPdfItem({ answer_type: 'counter' }), true);
  });

});

describe('Inspection status map', () => {
  const category = {
    subcategories: [{
      id: 10,
      name: 'Safety',
      groups: [{
        id: 20,
        name: 'Battery',
        items: [
          { id: 1, name: 'Passed', answer_type: 'passfail' },
          { id: 2, name: 'Failed', answer_type: 'passfail' },
          { id: 3, name: 'Not applicable', answer_type: 'passfail' },
          { id: 4, name: 'Missing', answer_type: 'number' },
          { id: 5, name: 'Measured', answer_type: 'text' },
          { id: 6, name: 'Checklist', answer_type: 'checktable', remarks: JSON.stringify({ rows: ['A'], columns: ['B'] }) },
          { id: 7, name: 'Timer', answer_type: 'stopwatch' },
        ],
      }],
    }],
  };

  it('distinguishes PASS, FAIL, N/A, answered, and unanswered items in template order', () => {
    const status = buildInspectionStatusMap(category, {
      1: { value: 'PASS' },
      2: { value: 'FAIL' },
      3: { value: 'N/A' },
      5: { value: '42' },
      6: { value: JSON.stringify({ '0_0': '1' }) },
    });

    assert.deepEqual(status.subcategories[0].groups[0].items.map(entry => entry.state), [
      'pass', 'fail', 'na', 'unanswered', 'answered', 'answered',
    ]);
    assert.deepEqual(status.counts, { pass: 1, fail: 1, na: 1, answered: 2, unanswered: 1 });
    assert.deepEqual(status.values, {
      1: 'PASS', 2: 'FAIL', 3: 'N/A', 4: '', 5: '42', 6: JSON.stringify({ '0_0': '1' }),
    });
    assert.equal(status.completed, 5);
    assert.equal(status.total, 6);
    assert.equal(status.percent, 83);
  });

  it('counts N/A as complete and excludes non-response items', () => {
    assert.equal(getInspectionItemState({ answer_type: 'passfail' }, 'N/A'), 'na');
    assert.equal(getInspectionItemState({ answer_type: 'stopwatch' }, ''), null);
  });

  it('keeps a check table unanswered when only stale cells are stored', () => {
    const checktable = category.subcategories[0].groups[0].items[5];
    assert.equal(getInspectionItemState(checktable, JSON.stringify({ '9_9': '1' })), 'unanswered');
  });

  it('does not round an incomplete category up to 100 percent', () => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      id: index + 1,
      name: `Item ${index + 1}`,
      answer_type: 'text',
    }));
    const answers = Object.fromEntries(items.slice(0, 199).map(entry => [entry.id, { value: 'done' }]));
    const status = buildInspectionStatusMap({
      subcategories: [{ id: 1, name: 'Sub', groups: [{ id: 2, name: 'Group', items }] }],
    }, answers);

    assert.equal(status.completed, 199);
    assert.equal(status.total, 200);
    assert.equal(status.percent, 99);
    assert.equal(status.complete, false);
  });

  it('treats a category without response items as complete', () => {
    const status = buildInspectionStatusMap({ subcategories: [] }, {});
    assert.equal(status.total, 0);
    assert.equal(status.percent, 100);
    assert.equal(status.complete, true);
  });
});

describe('Calculation editor transitions', () => {
  const rangeCalculation = {
    mode: 'suggestion',
    operation: 'range_lookup',
    sources: ['voltage'],
    precision: 0,
    ranges: [{ max: 200, value: 5 }],
  };

  it('changes only the mode of an existing calculation', () => {
    assert.deepEqual(calculationForMode(rangeCalculation, 'computed', { operation: 'multiply' }), {
      ...rangeCalculation,
      mode: 'computed',
    });
    assert.equal(calculationForMode(rangeCalculation, 'manual', {}), null);
  });

  it('uses the fallback only when enabling a manual field', () => {
    const fallback = { mode: 'computed', operation: 'multiply', sources: ['source'], factor: 1, precision: 2 };
    assert.deepEqual(calculationForMode(null, 'computed', fallback), fallback);
  });

  it('preserves all valid sources for sum and product transitions', () => {
    const sources = ['a', 'b', 'removed'];
    assert.equal(isMultiSourceCalculation('sum'), true);
    assert.equal(isMultiSourceCalculation('product'), true);
    assert.deepEqual(calculationSourcesForOperation(sources, 'product', ['a', 'b']), ['a', 'b']);
  });

  it('keeps only the first valid source for single-source operations', () => {
    assert.equal(isMultiSourceCalculation('multiply'), false);
    assert.deepEqual(calculationSourcesForOperation(['a', 'b'], 'multiply', ['a', 'b']), ['a']);
    assert.deepEqual(calculationSourcesForOperation(['removed', 'b'], 'range_lookup', ['b']), ['b']);
  });
});
