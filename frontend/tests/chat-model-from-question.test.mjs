import test from 'node:test';
import assert from 'node:assert/strict';
import { modelFromQuestionToSelect } from '../src/lib/chat-model-from-question.mjs';

test('未選択なら読み取った機種を「機種」に入れる', () => {
  assert.equal(modelFromQuestionToSelect('AXIEZ-LINKs', '', false), 'AXIEZ-LINKs');
});

test('画面で選択済みなら変えない', () => {
  assert.equal(modelFromQuestionToSelect('AXIEZ-LINKs', 'NEXCUBE', false), null);
});

test('法令モード・読み取りなし・選択肢にない値は入れない', () => {
  assert.equal(modelFromQuestionToSelect('AXIEZ-LINKs', '', true), null);
  assert.equal(modelFromQuestionToSelect(null, '', false), null);
  assert.equal(modelFromQuestionToSelect(undefined, '', false), null);
  assert.equal(modelFromQuestionToSelect('NEXIEZ', '', false), null);
});
