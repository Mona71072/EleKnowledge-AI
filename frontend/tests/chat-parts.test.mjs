import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// チャット画面（app/chat/page.tsx）から切り出した表示の部品（2026-11-19）。
// 切り出しで切り替えオフの見た目を変えていないことを、オフのときのクラスと文言が部品に残っていることで確かめる。
const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
const page = read('app/chat/page.tsx');
const part = (name) => read(`components/chat/${name}.tsx`);

const OFF_CLASSES = {
  ChatHeader: [
    'bg-white border-b border-gray-200 px-4 sm:px-6 py-2 flex justify-between items-center flex-shrink-0 shadow-sm backdrop-blur-sm bg-white/95',
    'w-7 h-7 bg-gradient-to-br from-blue-500 to-blue-600 rounded-lg flex items-center justify-center',
    'hidden sm:inline-block text-[0.625rem] text-gray-500 mt-0 leading-tight',
    'inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900',
  ],
  ChatSidebar: [
    "fixed md:static inset-y-0 left-0 z-50 md:z-auto w-64 bg-white border-r ${answerFirst ? 'border-ds-line' : 'border-gray-200'} flex flex-col h-full max-h-full",
    'flex-shrink-0 p-4 border-b border-gray-200 bg-gradient-to-b from-white to-gray-50',
    'bg-gradient-to-r from-blue-50 to-blue-100/50 border-l-4 border-blue-600 shadow-sm',
    'text-[0.6875rem] text-gray-500 mt-0 flex items-center gap-1.5',
  ],
  ChatEmptyState: [
    'w-16 h-16 mx-auto bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-lg',
    'mt-5 text-xs text-gray-400 leading-relaxed',
    'mt-5 text-xs leading-relaxed text-gray-500',
  ],
  ChatComposer: [
    'border-t border-gray-200 bg-white/95 backdrop-blur-sm sticky bottom-0 z-10 flex-shrink-0 shadow-lg',
    'rounded border border-violet-200 px-1 text-[0.625rem] text-violet-800',
    'mb-2 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-950',
    'mb-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900',
    'w-full px-3 py-2 pr-10 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500',
  ],
  ChatFilterBar: [
    "'border-blue-300 bg-blue-50 text-blue-700'",
    "'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'",
    'mt-2 rounded-lg border border-gray-200 bg-gray-50 p-3 space-y-2.5',
    'text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-1',
    'text-[0.6875rem] text-gray-400',
  ],
  ChatMessageBubble: [
    'px-4 py-3 rounded-2xl rounded-tl-md bg-violet-50 border border-violet-200 text-gray-900 shadow-sm max-w-full sm:max-w-[92%]',
    'px-4 py-3 rounded-2xl rounded-tl-md bg-white border border-gray-200 text-gray-900 shadow-sm max-w-full sm:max-w-[92%]',
    'w-6 h-6 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center',
    'rounded-lg border border-amber-200 bg-amber-50 p-3',
    'chat-markdown text-gray-800 text-[0.8125rem] sm:text-[0.875rem]',
    'text-[0.6875rem] mt-1.5 text-blue-100 text-right',
  ],
  ChatResearchStatus: [
    "'border-amber-300 bg-amber-50'",
    "'border-violet-200 bg-violet-50'",
    'mx-auto w-full max-w-3xl rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-xs leading-relaxed text-violet-950',
  ],
  ChatErrorBar: [
    'border-t border-red-200 bg-red-50 px-4 sm:px-6 py-3 flex-shrink-0',
    'text-sm text-red-800 flex-1',
  ],
};

for (const [name, classes] of Object.entries(OFF_CLASSES)) {
  test(`${name}: 切り替えオフのときのクラスを切り出す前のまま持っている`, () => {
    const src = part(name);
    for (const cls of classes) assert.ok(src.includes(cls), `${name}: ${cls}`);
    // 公開する部品には説明（JSDoc）を付ける
    assert.match(src, /\/\*\*[\s\S]*?\*\/\s*export function/);
  });
}

test('チャット画面は表示を部品に任せ、状態だけを持つ', () => {
  for (const name of ['ChatHeader', 'ChatSidebar', 'ChatEmptyState', 'ChatMessageBubble', 'ChatResearchStatus', 'ChatErrorBar', 'ChatComposer']) {
    assert.ok(page.includes(`<${name}`), name);
  }
  // 部品へ移した表示を page.tsx に二重に残さない
  for (const moved of ['セッションはまだありません', '追加で教えてください', '考え中...', '取扱機種の絞り込み 6 項目', '通常モードで質問する']) {
    assert.equal(page.includes(moved), false, moved);
  }
  // 状態（useState）と API 呼び出しは page.tsx に残す。部品は useState を持たない
  assert.match(page, /useState<Message\[\]>/);
  for (const name of Object.keys(OFF_CLASSES)) assert.equal(/useState|axios/.test(part(name)), false, name);
  // 1 ファイルの大きさの目安（2,000 行 → 1,100 行以下）
  assert.ok(page.split('\n').length <= 1100, `page.tsx: ${page.split('\n').length} 行`);
});

// オン（answerFirst ? '…' / `…` の最初の文字列）のクラスに、紫・グラデーション・個別の色・12px 未満の文字が無い
const INDIVIDUAL_COLOR = /gradient|violet-|indigo-|emerald-|amber-|blue-\d|gray-\d|red-\d|green-\d|text-\[10px\]|text-\[11px\]|text-\[0\.625rem\]|text-\[0\.6875rem\]/;
const onClassesOf = (src) => [...src.matchAll(/(?:ANSWER_FIRST|answerFirst)\s*\?\s*(['`])([\s\S]*?)\1/g)].map((m) => m[2]);
const ON_PARTS = [...Object.keys(OFF_CLASSES), 'ChatMessageFeedback', 'ProductWishModal'];

for (const name of ON_PARTS) {
  test(`${name}: 切り替えオンのときは基準の色（ds-）だけで組む`, () => {
    const src = part(name);
    const onClasses = onClassesOf(src);
    assert.ok(onClasses.length >= 2, `${name}: オンのクラスが少ない ${onClasses.length}`);
    for (const cls of onClasses) assert.equal(INDIVIDUAL_COLOR.test(cls), false, `${name}: ${cls}`);
    assert.ok(onClasses.some((cls) => cls.includes('ds-')), name);
  });
}

test('チャット画面: オンの背景は bg-ds-ground、部品には切り替えの値を渡す', () => {
  for (const cls of onClassesOf(page)) assert.equal(INDIVIDUAL_COLOR.test(cls), false, cls);
  assert.ok(page.includes("ANSWER_FIRST ? 'h-screen bg-ds-ground"));
  for (const name of ['ChatHeader', 'ChatSidebar', 'ChatEmptyState', 'ChatMessageBubble', 'ChatResearchStatus', 'ChatComposer', 'ProductWishModal']) {
    assert.match(page, new RegExp(`<${name}[^>]*?answerFirst=\\{ANSWER_FIRST\\}`), name);
  }
  assert.match(page, /<ChatTypingIndicator answerFirst=\{ANSWER_FIRST\} notice=\{searchWait\.text\} \/>/);
  assert.match(page, /<ChatErrorBar answerFirst=\{ANSWER_FIRST\}/);
});

test('オンのじっくり調査は紫をやめ、文字の印（Tag）で示す', () => {
  // 「開発中」は隣の印（注意の色）で示し、同じ言葉を 2 つ並べない
  const tags = /<Tag tone="info">じっくり調査<\/Tag>\s*\{researchModeSetting === 'beta' && <Tag tone="caution">開発中<\/Tag>\}/;
  assert.match(part('ChatMessageBubble'), tags);
  const status = part('ChatResearchStatus');
  assert.match(status, tags);
  // オフは切り出す前のまま（1 つの文字列）
  assert.match(status, /const researchLabel = researchModeSetting === 'beta' \? 'じっくり調査（開発中）' : 'じっくり調査';/);
  // 回答のカードは白の地・線の枠・角丸 12px（じっくり調査も同じ）
  assert.ok(part('ChatMessageBubble').includes("'px-4 py-3 rounded-xl bg-white border border-ds-line text-ds-text max-w-full sm:max-w-[92%]'"));
  // 要望の送信画面は、オンでは要望側も資料の依頼と同じ基準の色
  assert.match(part('ProductWishModal'), /const dsLook = isRequest \|\| answerFirst;/);
  assert.match(part('ProductWishModal'), /className=\{dsLook \? undefined : 'bg-violet-700/);
});

test('回答の本文の箇条書きは、空行のある項目（<li><p>）でも「・」と本文を同じ行に並べる（オン・オフ両方）', () => {
  const md = part('ChatMarkdown');
  assert.ok(md.includes('<li className="ml-2 [&>p:first-child]:inline">'));
  // オンの本文は ds- の色、オフの本文は今のまま
  assert.match(md, /export const answerFirstMarkdownComponents: Components = \{\s*\.\.\.markdownComponents,/);
  const onPart = md.slice(md.indexOf('export const answerFirstMarkdownComponents'), md.indexOf('export const normalizeTableMarkdown'));
  assert.equal(INDIVIDUAL_COLOR.test(onPart), false);
  assert.ok(md.includes('bg-gradient-to-r from-blue-50 to-indigo-50 border-b-2 border-blue-200'));
  assert.match(part('ChatMessageBubble'), /components=\{answerFirst \? answerFirstMarkdownComponents : markdownComponents\}/);
});

test('会話の型は src/types/chat.ts で共有する', () => {
  const types = read('types/chat.ts');
  for (const name of ['Message', 'Session', 'ResearchQuota']) assert.match(types, new RegExp(`export interface ${name}\\b`));
  assert.equal(/interface Message\b/.test(page), false);
  assert.match(page, /from '@\/types\/chat'/);
});
