import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableResearchSources, normalizeResearchSources, toggleResearchSource, listedSourceDocuments,
} from '../src/lib/research-sources.mjs';

test('C1: quota の sources.available を順序どおりに使い、無ければ技術資料だけ', () => {
  assert.deepEqual(availableResearchSources({ sources: { available: ['knowhow', 'document', 'law', 'web'] } }),
    ['document', 'law', 'knowhow']);
  assert.deepEqual(availableResearchSources({ limit: 10 }), ['document']);
  assert.deepEqual(availableResearchSources(null), ['document']);
});

test('C1: 選択は選べる対象に収め、最後の 1 つは外せない', () => {
  const available = ['document', 'law'];
  assert.deepEqual(normalizeResearchSources(['knowhow', 'law'], available), ['law']);
  assert.deepEqual(normalizeResearchSources(['knowhow'], available), ['document']);
  assert.deepEqual(toggleResearchSource(['document'], 'law', available), ['document', 'law']);
  assert.deepEqual(toggleResearchSource(['document', 'law'], 'document', available), ['law']);
  assert.deepEqual(toggleResearchSource(['law'], 'law', available), ['law']);
  assert.deepEqual(toggleResearchSource(['document'], 'knowhow', available), ['document']);
});

test('E6: 前の回の資料は参考資料の一覧に出さない', () => {
  const docs = [{ documentName: 'a.pdf' }, { documentName: 'old.pdf', round: 'previous' }];
  assert.deepEqual(listedSourceDocuments(docs), [{ documentName: 'a.pdf' }]);
  assert.deepEqual(listedSourceDocuments(undefined), []);
});
