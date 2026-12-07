import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableResearchSources, normalizeResearchSources, toggleResearchSource, listedSourceDocuments,
  canUseResearch, researchModeSetting,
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

test('じっくり調べるの選択肢は、設定がオンで、管理者と分かった利用者にだけ出す', () => {
  assert.equal(researchModeSetting('beta'), 'beta');
  assert.equal(researchModeSetting('on'), 'on');
  for (const value of ['off', '', undefined, null, 'true', 'ON', 'admin']) assert.equal(researchModeSetting(value), 'off');
  for (const setting of ['beta', 'on']) {
    assert.equal(canUseResearch(setting, true), true);
    // 管理者かどうかが分かる前（false）と、真偽値でない値では出さない
    for (const isAdmin of [false, undefined, null, 'true', 1]) assert.equal(canUseResearch(setting, isAdmin), false);
  }
  assert.equal(canUseResearch('off', true), false);
});
