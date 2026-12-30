import test from 'node:test';
import assert from 'node:assert/strict';
import { FINAL_STAGE, revealProgress } from '../src/blind.js';

test('one person cannot unlock the photo alone', () => {
  assert.equal(revealProgress(500, 0).stage, 0);
  assert.equal(revealProgress(500, 3).stage, 0);
});

test('the photo clears in steps as both people write', () => {
  assert.equal(revealProgress(4, 4).stage, 1);
  assert.equal(revealProgress(15, 40).revealed, false);
  assert.equal(revealProgress(16, 16).stage, FINAL_STAGE);
  assert.equal(revealProgress(16, 16).percent, 100);
  assert.deepEqual([revealProgress(5, 2).needFromMe, revealProgress(5, 2).needFromThem], [0, 2]);
});
