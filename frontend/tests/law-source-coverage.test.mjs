// 法令の出典の一覧に「全文／一部」の印を出す（設計 docs/design-2026-11-20-rag-streaming.md 10.3）。
// ストリームの sources・同期の done・履歴は同じ sourceDocuments を SourceDocumentList に渡すので、
// ここで描画を固定すれば 3 つの表示がそろう。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function loadSourceDocumentList() {
  const file = new URL('../src/components/chat/SourceDocumentList.tsx', import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: file.pathname,
  });
  const compiledModule = { exports: {} };
  const localRequire = (id) => {
    if (id === '@/components/ui/Tag') return { Tag: ({ tone: _tone, ...props }) => createElement('span', props) };
    if (id.startsWith('@/lib/')) return require(`../src/lib/${id.slice(6)}`);
    return require(id);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}

const { SourceDocumentList, lawCoverageNote } = loadSourceDocumentList();

// 合成の法令の出典（実在の回答ではない）
const lawDoc = (extra = {}) => ({
  documentName: '昭和四十七年労働省令第三十二号 第518条',
  title: '労働安全衛生規則',
  sourceUri: 'https://laws.e-gov.go.jp/law/347M50002000032',
  category: '法令',
  relevance: 0.8,
  lawCitation: {
    lawTitle: '労働安全衛生規則',
    lawNumber: '昭和四十七年労働省令第三十二号',
    provisionReference: '第518条',
    effectiveDate: '2026-04-01',
    sourceUrl: 'https://laws.e-gov.go.jp/law/347M50002000032',
  },
  ...extra,
});

function render(doc, answerFirst) {
  return renderToStaticMarkup(createElement(SourceDocumentList, {
    docs: [doc], isOpen: false, onToggle: () => {}, hrefFor: () => 'https://example.invalid/', answerFirst,
  }));
}

for (const answerFirst of [true, false]) {
  const view = answerFirst ? '回答を先に出す表示' : '今までの表示';

  test(`${view}: 同じ条文でも全文と一部で行が変わり、印の文言で区別できる`, () => {
    const full = render(lawDoc({ referenceCoverage: 'full', referenceCoverageReason: 'complete' }), answerFirst);
    const partial = render(lawDoc({ referenceCoverage: 'partial', referenceCoverageReason: 'time_budget' }), answerFirst);
    assert.notEqual(full, partial);
    assert.ok(full.includes('全文を参照') && !full.includes('一部を参照'));
    assert.ok(partial.includes('一部を参照') && !partial.includes('全文を参照'));
    // 一部のときは、全文を e-Gov で確かめるよう添える（色だけで区別しない）
    assert.ok(partial.includes('全文は e-Gov で確認してください'));
    // 診断用の理由は画面に出さない
    assert.ok(!full.includes('complete') && !partial.includes('time_budget'));
    // 法令名・施行日は今までどおり出る
    assert.ok(full.includes('施行 2026-04-01') && partial.includes('施行 2026-04-01'));
  });

  test(`${view}: 印の項目が無い出典・法令でない資料には何も出さない`, () => {
    const none = render(lawDoc(), answerFirst);
    assert.ok(!none.includes('全文を参照') && !none.includes('一部を参照'));
    const material = render({
      documentName: '据付要領書.pdf', sourceUri: 's3://example/据付要領書.pdf', category: 'C資料', relevance: 0.7,
      referenceCoverage: 'full',
    }, answerFirst);
    assert.ok(!material.includes('全文を参照') && !material.includes('一部を参照'));
  });
}

test('印の文言は full と partial だけに出し、知らない値には出さない', () => {
  assert.equal(lawCoverageNote(lawDoc({ referenceCoverage: 'full' })).label, '全文を参照');
  assert.equal(lawCoverageNote(lawDoc({ referenceCoverage: 'partial' })).label, '一部を参照');
  // 出典は回答より先に出る（ストリームの sources）ので「回答に使った」と書かない。別表の出典もあるので「条文」とも書かない
  // 補足は参照範囲だけを説明する（全文を読んだ後に字数の上限で一部に切り替えた時も正しい文になるように）
  assert.equal(lawCoverageNote(lawDoc({ referenceCoverage: 'full' })).title, 'この出典の参照範囲は、本文の全文です');
  assert.equal(
    lawCoverageNote(lawDoc({ referenceCoverage: 'partial', referenceCoverageReason: 'character_limit' })).title,
    'この出典の参照範囲は、本文の一部です。全文は e-Gov で確認してください',
  );
  for (const coverage of ['full', 'partial']) {
    const note = lawCoverageNote(lawDoc({ referenceCoverage: coverage }));
    assert.ok(!/回答|条文/u.test(`${note.label}${note.title}`), coverage);
  }
  assert.equal(lawCoverageNote(lawDoc({ referenceCoverage: 'other' })), null);
  assert.equal(lawCoverageNote(lawDoc()), null);
  assert.equal(lawCoverageNote({ referenceCoverage: 'full' }), null);
});
