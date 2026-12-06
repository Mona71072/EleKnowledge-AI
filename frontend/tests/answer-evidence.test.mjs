import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isAnswerFirstEnabled,
  isCautionEvidence,
  evidenceHeading,
  candidateMeta,
  relevanceBadge,
  notFoundNotice,
  docsNotInEvidence,
  isAnswerSettled,
  searchedScopeText,
  questionBefore,
  documentRequestDraft,
  modelChipLabel,
  isStandardNotFoundText,
  sourceDocumentLabel,
  showsCandidateList,
  pageForDocument,
  pagesForDocument,
  emptyStateText,
} from '../src/lib/answer-evidence.mjs';

// チャット画面（page.tsx）と、そこから切り出した表示の部品のソース
const readSrc = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
const CHAT_PARTS = ['ChatHeader', 'ChatSidebar', 'ChatEmptyState', 'ChatComposer', 'ChatFilterBar', 'ChatMessageBubble', 'ChatResearchStatus', 'ChatErrorBar'];
const chatPart = (name) => readSrc(`components/chat/${name}.tsx`);
const chatScreenSources = () => [readSrc('app/chat/page.tsx'), ...CHAT_PARTS.map(chatPart)].join('\n');

const strong = { category: '据付要領', pageNumber: 12, relevance: 0.83 };
const weak = { category: '据付要領', pageNumber: 3, relevance: 0.41, lowConfidence: true };

test('フラグは on のときだけ有効（未設定・ほかの値はオフ）', () => {
  assert.equal(isAnswerFirstEnabled('on'), true);
  for (const v of [undefined, '', 'off', 'true', '1', 'ON']) assert.equal(isAnswerFirstEnabled(v), false);
});

test('オフのときは今の見出しと補足のまま', () => {
  assert.equal(evidenceHeading('pages', [strong], false), '該当頁候補');
  assert.equal(evidenceHeading('pages', [strong, weak], false), '参考候補（低信頼）');
  assert.equal(evidenceHeading('not_found', [strong], false), '参考候補（低信頼）');
  assert.equal(candidateMeta(strong, false), '据付要領 · p.12 · 83%');
  assert.equal(candidateMeta(weak, false), '据付要領 · p.3 · 41% · 低信頼');
  assert.equal(relevanceBadge(0.826, false), '83%');
  assert.equal(notFoundNotice(false), '検索が弱いため断定回答はしていません');
});

test('オンのときは百分率と「低信頼」を出さず、弱い候補だけ「関連は弱い」', () => {
  assert.equal(candidateMeta(strong, true), '据付要領 · p.12');
  assert.equal(candidateMeta(weak, true), '据付要領 · p.3 · 関連は弱い');
  assert.equal(candidateMeta({ relevance: 0.9 }, true), 'ページ不明');
  assert.equal(relevanceBadge(0.826, true), null);
});

test('オンのときの見出し: 回答があれば「根拠」、見つからない時は根拠と呼ばない', () => {
  assert.equal(evidenceHeading('pages', [strong], true), '根拠');
  assert.equal(evidenceHeading('pages', [strong, weak], true), '根拠');
  assert.equal(evidenceHeading('not_found', [weak], true), '近そうな資料（答えは確認できていません）');
  assert.equal(notFoundNotice(true), 'この質問に答えられる資料は見つかりませんでした');
});

test('聞き返しに候補が付いても「根拠」と呼ばない', () => {
  assert.equal(evidenceHeading('clarify', [strong], true), '関係しそうな資料');
});

test('オンのとき、根拠に出した資料は参考資料から除く（オフでは除かない）', () => {
  const docs = [{ sourceUri: 's3://b/a.pdf' }, { sourceUri: 's3://b/b.pdf' }, { sourceUri: 's3://b/c.pdf' }];
  const candidates = [{ sourceUri: 's3://b/a.pdf', pageNumber: 3 }, { sourceUri: 's3://b/a.pdf', pageNumber: 9 }];
  assert.deepEqual(docsNotInEvidence(docs, candidates, true).map((d) => d.sourceUri), ['s3://b/b.pdf', 's3://b/c.pdf']);
  assert.equal(docsNotInEvidence(docs, candidates, false), docs);
  assert.equal(docsNotInEvidence(docs, undefined, true), docs);
  assert.equal(docsNotInEvidence(docs, [], true), docs);
  // 全部が根拠に出ていれば、参考資料は空になる
  assert.deepEqual(docsNotInEvidence([docs[0]], candidates, true), []);
});

test('根拠は、本文を出し終えてから出す', () => {
  assert.equal(isAnswerSettled({ isStreaming: false, shownLength: 0, fullLength: 100 }), true);
  assert.equal(isAnswerSettled({ isStreaming: true, shownLength: 0, fullLength: 100 }), false);
  assert.equal(isAnswerSettled({ isStreaming: true, shownLength: 99, fullLength: 100 }), false);
  assert.equal(isAnswerSettled({ isStreaming: true, shownLength: 100, fullLength: 100 }), true);
});

test('チャット画面は、根拠の表示と参考資料の重複除きをこの部品に任せている', () => {
  // 会話 1 件の表示は ChatMessageBubble に切り出した（2026-11-19）。page.tsx には候補の一覧を書かない
  const page = readSrc('app/chat/page.tsx');
  const bubble = chatPart('ChatMessageBubble');
  assert.match(bubble, /answerFirst && message\.pageCandidates[\s\S]{0,120}isAnswerSettled\(/);
  assert.match(bubble, /docsNotInEvidence\(\s*getUniqueDocs\(listedSourceDocuments\(message\.sourceDocuments\)\)/);
  // 候補の一覧は、オフ用（本文の上）とオン用（本文の下）の 2 か所だけ
  assert.equal(bubble.split('<PageCandidateList').length - 1, 2);
  assert.equal(page.split('<PageCandidateList').length - 1, 0);
  assert.match(bubble, /!answerFirst && message\.pageCandidates/);
  // 部品にはチャット画面の切り替えの値をそのまま渡す
  assert.match(page, /<ChatMessageBubble[\s\S]{0,200}answerFirst=\{ANSWER_FIRST\}/);
});

test('探した範囲は、いまの絞り込みから作る', () => {
  assert.equal(searchedScopeText({}), '絞り込みなし（入っている資料の全部）');
  assert.equal(searchedScopeText({ model: 'AXIEZ-LINKs' }), '機種: AXIEZ-LINKs');
  assert.equal(searchedScopeText({ model: 'AXIEZ-LINKs', categoryCount: 2 }), '機種: AXIEZ-LINKs／資料の種類: 2 種に絞り込み');
  assert.equal(searchedScopeText({ model: 'X', isLawMode: true }), '法令');
});

test('回答の直前の質問を取り出す', () => {
  const messages = [
    { role: 'user', content: '最初の質問' },
    { role: 'assistant', content: 'A' },
    { role: 'user', content: '  次の質問 ' },
    { role: 'assistant', content: 'B' },
  ];
  assert.equal(questionBefore(messages, 3), '次の質問');
  assert.equal(questionBefore(messages, 1), '最初の質問');
  assert.equal(questionBefore(messages, 0), '');
  assert.equal(questionBefore(undefined, 2), '');
});

test('資料の依頼の下書きは、質問を入れ、長い質問は切る', () => {
  const draft = documentRequestDraft('ピット深さの基準は？');
  assert.match(draft, /^【資料の依頼】\n質問: ピット深さの基準は？\n入れてほしい資料/);
  const long = documentRequestDraft('あ'.repeat(900));
  assert.ok(long.length < 400);
  assert.match(long, /…\n/);
});

test('見つからない時の案内は、オンのときだけ新しい部品で出し、「じっくり調べる」を含まない', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const bubble = chatPart('ChatMessageBubble');
  const panel = readFileSync(new URL('../src/components/chat/NotFoundPanel.tsx', import.meta.url), 'utf8');
  assert.match(bubble, /answerFirst && message\.responseType === 'not_found' && \(\s*<NotFoundPanel/);
  assert.match(bubble, /!answerFirst && message\.responseType === 'not_found'/);
  const body = panel.replace(/\/\*\*[\s\S]*?\*\//g, '');
  assert.equal(body.includes('じっくり'), false);
  assert.match(panel, /@\/components\/ui\/ChoiceCard/);
  // 法令では「絞り込みを外して探す」を出さない。書きかけの要望は上書きしない
  assert.match(bubble, /!isLawMode && \(selectedCategories\.length > 0 \|\| selectedModel\)\s*\?\s*onRetryWithoutFilters\s*:\s*undefined/);
  assert.match(page, /if \(!wishText\.trim\(\)\) setWishText\(documentRequestDraft\(/);
  // 質問に機種名があれば、外してもその機種で探すことを利用者に伝える
  assert.match(panel, /質問に機種名が入っているときは/);
  // 個別の色を書かず、基準の色（ds-）だけで組む
  assert.equal(/(amber|blue|gray|red|violet)-\d/.test(panel), false);
});

test('機種のチップは、質問から読み取ったときだけそう書く（オフでは今のまま）', () => {
  assert.equal(modelChipLabel('AXIEZ-LINKs', true, true), '機種: AXIEZ-LINKs（質問から判断・変更する）');
  assert.equal(modelChipLabel('AXIEZ-LINKs', false, true), '機種: AXIEZ-LINKs');
  assert.equal(modelChipLabel('AXIEZ-LINKs', true, false), 'AXIEZ-LINKs');
  // 絞り込みは ChatFilterBar に切り出した（2026-11-19）
  const filterBar = chatPart('ChatFilterBar');
  // 画面で選び直したら「質問から判断」を外す
  assert.match(filterBar, /setModelPickedFromQuestion\(''\);\s*setSelectedModel\(\(prev\)/);
});

test('見つからない時の定型文だけ、本文を出さない（法令の文言などは出す）', () => {
  const standard = '条件に合う頁が十分に見つかりませんでした。\n機種・症状・対象部位を具体化して再検索してください。';
  assert.equal(isStandardNotFoundText(standard), true);
  assert.equal(isStandardNotFoundText('※機種を質問から判断しました。\n\n' + standard), true);
  assert.equal(isStandardNotFoundText('現行法令データから十分な根拠を確認できませんでした。'), false);
  assert.equal(isStandardNotFoundText(''), false);
  assert.equal(isStandardNotFoundText(undefined), false);
  // サーバーの定型文が変わったら、この判定も直す（develop のサーバーは今この文言）
  const lambda = readFileSync(new URL('../../lambda/rag/rag-function/query_policy.py', import.meta.url), 'utf8');
  assert.ok(lambda.includes('条件に合う頁が十分に見つかりませんでした'));
  // 言い換えた後の文言（itai 環境。サーバーの変更は別の PR）も定型文として扱う
  assert.equal(isStandardNotFoundText('条件に合う資料が十分に見つかりませんでした。\n言い方を変えるか、資料の名前・機種・作業の場面などの手がかりを足して、もう一度質問してください。'), true);
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  assert.ok(chatPart('ChatMessageBubble').includes("answerFirst && message.responseType === 'not_found' && isStandardNotFoundText(message.content)"));
  // 資料の依頼は、題と説明を変えて開く。ヘッダーのボタンは要望のまま
  assert.ok(page.includes("openWishModal('document_request')"));
  assert.ok(page.includes('onOpenWish={() => openWishModal()}'));
  assert.ok(chatPart('ChatHeader').includes('onClick={() => onOpenWish()}'));
});

test('参考資料の名前: 法令は法令名と条、資料は題とファイル名', () => {
  assert.equal(sourceDocumentLabel({ documentName: 'GM-01-05-D.pdf', title: '現場代理人業務マニュアル' }), '現場代理人業務マニュアル【GM-01-05-D.pdf】');
  assert.equal(sourceDocumentLabel({ documentName: 'TI-1404.pdf' }), '【TI-1404.pdf】');
  assert.equal(
    sourceDocumentLabel({ documentName: 'x', lawCitation: { lawTitle: '建築基準法', lawNumber: '昭和二十五年法律第二百一号', provisionReference: '第34条' } }),
    '建築基準法【昭和二十五年法律第二百一号 第34条】',
  );
});

test('参考資料の一覧は部品に切り出し、オフの見た目のクラスを保っている', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const bubble = chatPart('ChatMessageBubble');
  const list = readFileSync(new URL('../src/components/chat/SourceDocumentList.tsx', import.meta.url), 'utf8');
  assert.equal(bubble.split('<SourceDocumentList').length - 1, 1);
  assert.equal(page.split('<SourceDocumentList').length - 1, 0);
  for (const src of [page, bubble]) assert.equal(src.includes('さらに ${extraDocs.length} 件表示'), false);
  // 切り出す前と同じクラス（オフの表示を変えない）
  assert.ok(list.includes('mt-3 pt-2 border-t border-gray-200 space-y-1.5'));
  assert.ok(list.includes('flex items-center gap-2 text-sm text-blue-600 hover:text-blue-700 hover:underline transition-all duration-200 p-1.5 rounded-lg hover:bg-blue-50 group'));
  // オンのときは種類の印を文字で出す
  assert.ok(list.includes('<Tag tone="law">法令</Tag>'));
  // 技術資料の行に「正式資料」の印は付けない（法令だけ印で区別する）
  assert.equal(list.includes('正式資料'), false);
  assert.ok(list.includes('{doc.lawCitation ? <Tag tone="law">法令</Tag> : null}'));
});

test('オンのとき、通常の回答では候補の一覧を別に出さない（見つからない時と聞き返しは出す）', () => {
  assert.equal(showsCandidateList('pages', true), false);
  assert.equal(showsCandidateList('research', true), false);
  assert.equal(showsCandidateList(undefined, true), false);
  assert.equal(showsCandidateList('not_found', true), true);
  assert.equal(showsCandidateList('clarify', true), true);
  // オフでは今までどおり出す
  for (const t of ['pages', 'not_found', 'clarify', undefined]) assert.equal(showsCandidateList(t, false), true);
});

test('参考資料から開くページは、候補の先頭のページ。無ければ資料のページ', () => {
  const candidates = [
    { sourceUri: 's3://b/a.pdf', pageNumber: 7 },
    { sourceUri: 's3://b/a.pdf', pageNumber: 2 },
    { sourceUri: 's3://b/b.pdf' },
  ];
  assert.equal(pageForDocument({ sourceUri: 's3://b/a.pdf', pageNumber: 1 }, candidates), 7);
  assert.equal(pageForDocument({ sourceUri: 's3://b/b.pdf', pageNumber: 4 }, candidates), 4);
  assert.equal(pageForDocument({ sourceUri: 's3://b/c.pdf' }, candidates), undefined);
  assert.equal(pageForDocument({ sourceUri: 's3://b/a.pdf', pageNumber: 3 }, undefined), 3);
});

test('同じ資料の複数ページは、順位の順に重複なく全部出す（最大 4）', () => {
  const candidates = [
    { sourceUri: 's3://b/a.pdf', pageNumber: 8 },
    { sourceUri: 's3://b/b.pdf', pageNumber: 1 },
    { sourceUri: 's3://b/a.pdf', pageNumber: 3 },
    { sourceUri: 's3://b/a.pdf', pageNumber: 8 },
    { sourceUri: 's3://b/a.pdf' },
  ];
  assert.deepEqual(pagesForDocument({ sourceUri: 's3://b/a.pdf', pageNumber: 2 }, candidates), [8, 3]);
  assert.deepEqual(pagesForDocument({ sourceUri: 's3://b/c.pdf', pageNumber: 5 }, candidates), [5]);
  assert.deepEqual(pagesForDocument({ sourceUri: 's3://b/c.pdf' }, candidates), []);
  const many = [1, 2, 3, 4, 5, 6].map((p) => ({ sourceUri: 's3://b/a.pdf', pageNumber: p }));
  assert.deepEqual(pagesForDocument({ sourceUri: 's3://b/a.pdf' }, many), [1, 2, 3, 4]);
  // 先頭のページは、行の資料名が開くページ（pageForDocument）と同じ
  assert.equal(pagesForDocument({ sourceUri: 's3://b/a.pdf' }, candidates)[0], pageForDocument({ sourceUri: 's3://b/a.pdf' }, candidates));
});

test('注意の色は、見つからない時と弱い候補を含む時', () => {
  assert.equal(isCautionEvidence('pages', [strong]), false);
  assert.equal(isCautionEvidence('pages', [strong, weak]), true);
  assert.equal(isCautionEvidence('not_found', []), true);
  assert.equal(isCautionEvidence('pages', undefined), false);
});

test('オンのときの文言に、利用者に出さない語が無い', () => {
  const texts = [
    evidenceHeading('pages', [weak], true),
    evidenceHeading('not_found', [weak], true),
    candidateMeta(weak, true),
    notFoundNotice(true),
  ].join(' ');
  for (const word of ['低信頼', '検索が弱い', 'RAG', 'スコア', '%']) assert.equal(texts.includes(word), false, word);
});

test('チャット画面は文言と百分率をこの部品経由で出す（直書きに戻さない）', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const list = readFileSync(new URL('../src/components/chat/PageCandidateList.tsx', import.meta.url), 'utf8');
  // 切り出した部品（会話 1 件ほか）にも直書きしない
  for (const src of [page, list, ...CHAT_PARTS.map(chatPart)]) {
    assert.equal(src.includes('低信頼'), false);
    assert.equal(src.includes('検索が弱いため'), false);
    assert.equal(/relevance \* 100/.test(src), false);
  }
  assert.match(page, /NEXT_PUBLIC_ANSWER_FIRST/);
});

test('最初の画面の見出しと説明は、オンの通常モードだけ新しい文言にする（法令とオフは今のまま）', () => {
  assert.deepEqual(emptyStateText(true, false), {
    heading: '何を調べますか',
    description:
      '困りごとをそのまま入力してください。資料を探し、参考資料のページと一緒に答えます。最終の確認と判断はご自身でお願いします。',
  });
  assert.deepEqual(emptyStateText(false, false), {
    heading: '何をお調べしますか？',
    description: '技術資料を検索し、参考資料（根拠）つきで回答します',
  });
  const law = {
    heading: 'どの法令をお調べしますか？',
    description: '現行法令を検索し、根拠条文とe-Gov原文へのリンクを表示します。',
  };
  assert.deepEqual(emptyStateText(true, true), law);
  assert.deepEqual(emptyStateText(false, true), law);
  // 最初の画面は ChatEmptyState に切り出した（2026-11-19）。切り替えの値は page.tsx から渡す
  assert.match(chatPart('ChatEmptyState'), /emptyStateText\(answerFirst, isLawMode\)\.heading/);
  assert.match(readSrc('app/chat/page.tsx'), /<ChatEmptyState\s+answerFirst=\{ANSWER_FIRST\}/);
});

test('オンのときの主ボタン・質問の吹き出し・選択中チップは基準の色だけで組み、オフの見た目は残す', () => {
  // 画面の部品へ切り出した（2026-11-19）ので、page.tsx と部品をまとめて見る。部品では切り替えを answerFirst で受ける
  const page = chatScreenSources();
  // オンの側（ANSWER_FIRST ? '…' : '…' の最初の文字列）に紫・グラデーション・個別の色が無い
  const onClasses = [...page.matchAll(/(?:ANSWER_FIRST|answerFirst)\s*\?\s*'([^']*)'/g)].map((m) => m[1]);
  assert.ok(onClasses.length >= 6, `オンのクラスが少ない: ${onClasses.length}`);
  for (const cls of onClasses) {
    assert.equal(/gradient|violet-|indigo-|blue-\d|gray-\d|text-\[10px\]/.test(cls), false, cls);
  }
  assert.ok(onClasses.some((c) => c.includes('rounded-[0.875rem] rounded-br-[0.125rem] bg-ds-primary')), '質問の吹き出し');
  assert.ok(onClasses.filter((c) => /min-h-11 .*bg-ds-primary .*font-bold/.test(c)).length >= 2, '送信と新規チャット');
  const chip = page.match(/const SELECTED_CHIP_CLASS =\s*'([^']*)'/);
  assert.ok(chip, 'SELECTED_CHIP_CLASS');
  for (const part of ['border-ds-primary', 'bg-ds-primary-soft', 'text-ds-primary-strong', 'rounded-full', 'min-h-7', 'text-xs']) {
    assert.ok(chip[1].includes(part), part);
  }
  // オフのときの今のクラスは消さない
  for (const off of [
    'border-violet-200 rounded-lg text-xs sm:text-sm font-medium text-violet-800 bg-violet-50',
    'bg-gradient-to-br from-blue-600 to-blue-700 text-white shadow-sm',
    'bg-blue-100 text-blue-800 text-xs px-2.5 py-1',
    'bg-indigo-100 text-indigo-800 text-xs px-2.5 py-1',
    'text-[0.625rem] font-bold min-w-[1.125rem] h-[1.125rem]',
  ]) {
    assert.ok(page.includes(off), off);
  }
  assert.equal((page.match(/bg-gradient-to-r from-blue-600 to-blue-700 text-white rounded-lg/g) || []).length, 2);
});

test('見つからない時のカードが 1 枚（絞り込みなし）のときは 2 列にしない', () => {
  const panel = readFileSync(new URL('../src/components/chat/NotFoundPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /onRetryWithoutFilters \? 'sm:grid-cols-2' : ''/);
});

test('資料の種類は 1 つだけ出す（2 つ付く資料は大きい分類のほう）', async () => {
  const { primaryCategory } = await import('../src/lib/answer-evidence.mjs');
  assert.equal(primaryCategory(['据付ノート', '据付ノート(LINKs手配資料)']), '据付ノート');
  assert.equal(primaryCategory(['据付ノート(LINKs手配資料)', '据付ノート']), '据付ノート');
  assert.equal(primaryCategory(['据付基準', 'TI']), '据付基準');
  assert.equal(primaryCategory(' 据付基準 '), '据付基準');
  assert.equal(primaryCategory([]), '');
  assert.equal(primaryCategory(undefined), '');
  assert.equal(primaryCategory([null, ' ', 'C資料']), 'C資料');
});
