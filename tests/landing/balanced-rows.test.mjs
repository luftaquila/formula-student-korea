import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { balancedRowSizes } from '../../landing/src/balanced-rows.js';

describe('landing menu row distribution', () => {
  it('uses the fewest rows and keeps row counts balanced at every screen capacity', () => {
    for (let capacity = 1; capacity <= 6; capacity++) {
      assert.deepEqual(balancedRowSizes(0, capacity), []);
      for (let count = 1; count <= 100; count++) {
        const rows = balancedRowSizes(count, capacity);
        assert.equal(rows.length, Math.ceil(count / capacity));
        assert.equal(rows.reduce((sum, size) => sum + size, 0), count);
        assert.ok(rows.every(size => size >= 1 && size <= capacity));
        assert.ok(Math.max(...rows) - Math.min(...rows) <= 1);
        assert.deepEqual(rows, [...rows].sort((a, b) => b - a));
      }
    }
  });
});
