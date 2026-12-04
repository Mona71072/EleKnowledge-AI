import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {
  SEARCH_IDLE_BEFORE_NOTICE_MS, isSharedKbSearchAnswer, shouldOfferSearchWaitNotice,
} from '../src/lib/search-wait-notice.mjs';

// 画面の送信処理（handleSendMessage）を切り出して動かし、質問ごとに「待ちの案内を出してよいか」が
// どう決まるかを確かめる。API は合成の応答を返す。
const source = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findVariable(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must exist in the chat page`);
  return found;
}

function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}

function setup() {
  const state = { now: 1_800_000_000_000, responseType: 'pages', offers: [] };
  class FakeDate extends Date {
    constructor() { super(state.now); }
    static now() { return state.now; }
  }
  const context = {
    Error, Date: FakeDate, console: { error() {} },
    crypto: { randomUUID: () => 'synthetic-request' },
    axios: {
      // 回答を待っている間に、タイマーの効果が見る値を控える
      post: async () => {
        state.offers.push(context.offerSearchWaitNoticeRef.current);
        return { data: { content: 'synthetic answer', responseType: state.responseType, aiMessageId: 'synthetic-ai' } };
      },
    },
    lastSearchAnswerAtRef: { current: null }, offerSearchWaitNoticeRef: { current: false },
    isSharedKbSearchAnswer, shouldOfferSearchWaitNotice,
    pendingResearchRequestRef: { current: null }, textareaRef: { current: null },
    setError() {}, setLoading() {}, setMessages() {}, setInput() {},
    setStreamingMessageId() {}, setStreamingMessages() {},
    setSelectedModel() {}, setModelPickedFromQuestion() {}, setCurrentSession() {},
    modelFromQuestionToSelect: () => null,
    fetchSessions: async () => {}, fetchSessionMessages: async () => {},
    handleAuthenticationError: () => false,
    getAuthToken: async () => 'synthetic-token',
    ragMode: 'normal', answerMode: 'normal', researchModeAvailable: true,
    loading: false, researchIsRunning: false, readOnlySession: false,
    userId: 'synthetic-user', input: 'synthetic question', currentSession: 'synthetic-session',
    isLawMode: false, selectedCategories: [], selectedModel: '',
    API_URL: 'https://rag.invalid', RESEARCH_API_URL: 'https://research.invalid',
  };
  const send = () => compile(findVariable('handleSendMessage'), context)();
  return { context, state, send };
}

test('開いて最初の質問は出してよく、回答が返った直後の質問は出さず、10 分あいたらまた出してよい', async () => {
  const { state, send } = setup();
  await send();
  state.now += 60_000;
  await send();
  state.now += SEARCH_IDLE_BEFORE_NOTICE_MS;
  await send();
  assert.deepEqual(state.offers, [true, false, true]);
});

test('聞き返しの回答は検索をしていないので、次の質問でも出してよいまま', async () => {
  const { state, send } = setup();
  state.responseType = 'clarify';
  await send();
  state.now += 60_000;
  state.responseType = 'pages';
  await send();
  state.now += 60_000;
  await send();
  assert.deepEqual(state.offers, [true, true, false]);
});

test('法令モードでは出さず、法令の回答は共有のナレッジベースの検索に数えない', async () => {
  const { context, state, send } = setup();
  context.isLawMode = true;
  context.ragMode = 'law';
  await send();
  state.now += 60_000;
  context.isLawMode = false;
  context.ragMode = 'normal';
  await send();
  assert.deepEqual(state.offers, [false, true]);
});
