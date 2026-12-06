import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as answerEvidence from '../src/lib/answer-evidence.mjs';

const require = createRequire(import.meta.url);

// 資料の一覧の部品の実物を描画する（TypeScript を変換して読み込む）
function loadTsx(path) {
  const filename = new URL(path, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: filename.pathname,
  });
  const compiledModule = { exports: {} };
  const localRequire = (name) => {
    if (name === '@/components/ui/Tag') return loadTsx('../src/components/ui/Tag.tsx');
    if (name === '@/lib/answer-evidence.mjs') return answerEvidence;
    // クラス名をつなぐだけの関数。見た目は確かめないので、単純な形に差し替える
    if (name === '@/lib/utils') return { cn: (...classes) => classes.filter(Boolean).join(' ') };
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}

const { SourceDocumentList } = loadTsx('../src/components/chat/SourceDocumentList.tsx');
const { PageCandidateList } = loadTsx('../src/components/chat/PageCandidateList.tsx');

const openable = { documentName: 'GM-01-05-D.pdf', sourceUri: 's3://bucket/GM-01-05-D.pdf', pages: [3, 7], relevance: 0.9 };
// ページは、開ける資料に無い番号にする（開けない資料の行に文字で残ることを見分けるため）
const blocked = { documentName: 'OLD-0001.pdf', sourceUri: 'http://example.com/OLD-0001.pdf', pages: [58], relevance: 0.8 };
// 呼び出し側（ChatMessageBubble）と同じ約束: 開ける時だけ URL を返し、開けない時は undefined
const hrefFor = (doc, page) => (doc === blocked ? undefined : `/doc?uri=${encodeURIComponent(doc.sourceUri)}${page ? `#page=${page}` : ''}`);

function render(answerFirst) {
  return renderToStaticMarkup(
    createElement(SourceDocumentList, { docs: [openable, blocked], isOpen: false, onToggle() {}, hrefFor, answerFirst }),
  );
}

for (const answerFirst of [true, false]) {
  const label = answerFirst ? '回答を先に出す表示' : '今までの表示';

  test(`${label}: 開ける資料は今までどおりリンクになる`, () => {
    const html = render(answerFirst);
    assert.match(html, /<a href="\/doc\?uri=s3%3A%2F%2Fbucket%2FGM-01-05-D\.pdf[^"]*"[^>]*>/u);
    if (answerFirst) {
      assert.match(html, /href="\/doc\?uri=s3%3A%2F%2Fbucket%2FGM-01-05-D\.pdf#page=7"[^>]*aria-label="[^"]*GM-01-05-D\.pdf[^"]* の 7 ページを開く"/u);
    }
  });

  test(`${label}: 開ける URL が無い資料は、リンクにせず名前を文字で出す`, () => {
    const html = render(answerFirst);
    assert.match(html, /OLD-0001\.pdf/u, '資料の名前は出す');
    assert.equal((html.match(/<a /gu) ?? []).length, answerFirst ? 3 : 1, 'リンクは開ける資料の分だけ');
    assert.doesNotMatch(html, /<a(?![^>]*\bhref=)[^>]*>/u, 'href の無い <a> を出さない');
    assert.doesNotMatch(html, /OLD-0001\.pdf[^"<]* の \d+ ページを開く/u, '開けないページに「開く」の操作を出さない');
    if (answerFirst) {
      assert.match(html, /<span[^>]*>p\.58<\/span>/u, '開けない資料のページは、文字で残す');
      assert.doesNotMatch(html, /<a [^>]*>(?:(?!<\/a>).)*p\.58/u, '開けない資料のページをリンクにしない');
    }
    assert.doesNotMatch(html, /example\.com/u, '落とした URL を画面に出さない');
  });
}

const openCandidate = { documentName: 'TI-1404.pdf', sourceUri: 's3://bucket/TI-1404.pdf', pageNumber: 4, relevance: 0.9 };
const blockedCandidate = { documentName: 'OLD-0002.pdf', sourceUri: 'http://example.com/OLD-0002.pdf', pageNumber: 2, relevance: 0.8 };

for (const answerFirst of [true, false]) {
  const label = answerFirst ? '回答を先に出す表示' : '今までの表示';

  test(`ページの候補・${label}: 開ける候補だけがリンクになり、開けない候補は名前を文字で出す`, () => {
    const html = renderToStaticMarkup(
      createElement(PageCandidateList, {
        candidates: [openCandidate, blockedCandidate],
        answerFirst,
        hrefFor: (candidate) => (candidate === blockedCandidate ? undefined : `/doc?uri=${encodeURIComponent(candidate.sourceUri)}#page=${candidate.pageNumber}`),
      }),
    );
    assert.match(html, /<a href="\/doc\?uri=s3%3A%2F%2Fbucket%2FTI-1404\.pdf#page=4"[^>]*>/u);
    assert.match(html, /OLD-0002\.pdf/u, '候補の名前は出す');
    assert.equal((html.match(/<a /gu) ?? []).length, 1, 'リンクは開ける候補の分だけ');
    assert.doesNotMatch(html, /<a(?![^>]*\bhref=)[^>]*>/u, 'href の無い <a> を出さない');
    assert.doesNotMatch(html, /example\.com/u, '落とした URL を画面に出さない');
  });
}
