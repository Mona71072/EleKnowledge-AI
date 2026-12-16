import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// 回答の評価（👍👎）の処理は、チャット画面（app/chat/page.tsx）から useAnswerFeedback へ移した（2026-12-08）。
// 画面がフックを呼んでいることと、移した処理の動き（送る中身・案内・失敗の時の戻し）を確かめる。
const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
const page = read('app/chat/page.tsx');
const hookSource = read('hooks/useAnswerFeedback.ts');

test('チャット画面は評価の処理を useAnswerFeedback に任せ、画面に二重に残さない', () => {
  assert.match(page, /import \{ useAnswerFeedback \} from '@\/hooks\/useAnswerFeedback';/u);
  assert.match(page, /\} = useAnswerFeedback\(\{ currentSession, messages, setMessages, getAuthToken, chatApiUrl: CHAT_API_URL, setToast \}\);/u);
  // 評価の欄と送信の処理は、画面の部品へそのまま渡す
  for (const prop of [
    'feedbackPanelOpen={pendingBadMessageId === message.id}',
    'pendingComment={pendingBadComment}',
    'feedbackBusy={Boolean(feedbackBusyIds[message.id])}',
    "onGood={() => handleFeedback(message.id, 'good')}",
    "onBad={() => handleFeedback(message.id, 'bad')}",
    'onReason={(reason) => handleBadReason(message.id, reason)}',
    'onCommentChange={setPendingBadComment}',
    'onCommentSubmit={() => handleBadCommentOnly(message.id)}',
    'onOpenPanel={() => openBadReasonPanel(message.id, message.feedbackComment)}',
  ]) assert.ok(page.includes(prop), prop);
  // 移した処理と状態を page.tsx に残さない
  for (const moved of ['const handleFeedback', 'const handleBadReason', 'const handleBadCommentOnly', 'const openBadReasonPanel', 'useState<Record<string, true>>', '/feedback`', '評価の送信に失敗しました']) {
    assert.equal(page.includes(moved), false, moved);
  }
  // フックは評価の欄の状態を持ち、評価の API を呼ぶ
  assert.match(hookSource, /export function useAnswerFeedback\(/u);
  assert.match(hookSource, /axios\.put\(`\$\{chatApiUrl\}\/chat\/messages\/\$\{messageId\}\/feedback`/u);
});

// --- フックの関数を取り出して動かす（chat-page-messages.test.mjs と同じやり方） ---

const hookAst = ts.createSourceFile('useAnswerFeedback.ts', hookSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function findVariable(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(hookAst) === name) found = node.initializer.getText(hookAst);
    ts.forEachChild(node, visit);
  }
  visit(hookAst);
  assert.ok(found, `${name} must exist`);
  return found;
}

function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}

function feedbackContext({ put }) {
  const original = { id: 'a1', role: 'assistant', content: '回答', feedback: null, feedbackReason: null, feedbackComment: null };
  const other = { id: 'b1', role: 'assistant', content: '別の回答', feedback: null, feedbackReason: null, feedbackComment: null };
  const state = { messages: [original, other], busy: {}, pendingId: 'none', pendingComment: 'none', toasts: [], puts: [] };
  const apply = (value, current) => (typeof value === 'function' ? value(current) : value);
  const context = {
    console: { error() {} },
    currentSession: 'synthetic-session', messages: [original, other], feedbackBusyIds: {},
    FEEDBACK_COMMENT_MAX: 200, chatApiUrl: 'https://chat.invalid',
    getAuthToken: async () => 'synthetic-token',
    axios: { put: async (url, body, config) => { state.puts.push({ url, body, auth: config.headers.Authorization }); return put(url, body, config); } },
    setMessages: (value) => { state.messages = apply(value, state.messages); },
    setFeedbackBusyIds: (value) => { state.busy = apply(value, state.busy); },
    setPendingBadMessageId: (value) => { state.pendingId = apply(value, state.pendingId); },
    setPendingBadComment: (value) => { state.pendingComment = apply(value, state.pendingComment); },
    setToast: (value) => state.toasts.push(value),
  };
  return { context, state, original };
}

test('useAnswerFeedback: 👍 は評価の API へ送り、記録したと案内する', async () => {
  const { context, state } = feedbackContext({ put: async () => ({}) });
  await compile(findVariable('handleFeedback'), context)('a1', 'good');
  assert.deepEqual(JSON.parse(JSON.stringify(state.puts)), [{
    url: 'https://chat.invalid/chat/messages/a1/feedback',
    body: { sessionId: 'synthetic-session', feedback: 'good' },
    auth: 'Bearer synthetic-token',
  }]);
  assert.equal(state.messages[0].feedback, 'good');
  assert.equal(state.pendingId, null);
  assert.deepEqual(JSON.parse(JSON.stringify(state.toasts)), [{ message: 'ありがとうございます。評価を記録しました。', variant: 'success' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.busy)), {});
});

test('useAnswerFeedback: 👎 の初回は理由の欄を開くだけで案内しない。理由と補足は一緒に送る', async () => {
  const first = feedbackContext({ put: async () => ({}) });
  await compile(findVariable('handleFeedback'), first.context)('a1', 'bad');
  assert.equal(first.state.pendingId, 'a1');
  assert.deepEqual(first.state.toasts, []);

  const withComment = feedbackContext({ put: async () => ({}) });
  await compile(findVariable('handleFeedback'), withComment.context)('a1', 'bad', 'wrong_doc', '  古い版の手順  ');
  assert.deepEqual(JSON.parse(JSON.stringify(withComment.state.puts[0].body)), {
    sessionId: 'synthetic-session', feedback: 'bad', reason: 'wrong_doc', comment: '古い版の手順',
  });
  assert.equal(withComment.state.pendingId, null);
  assert.deepEqual(JSON.parse(JSON.stringify(withComment.state.toasts)), [{ message: '補足を記録しました。', variant: 'success' }]);
});

test('useAnswerFeedback: 👎A の送信失敗は、後から開いた 👎B の理由欄を閉じない', async () => {
  let rejectA;
  const { context, state } = feedbackContext({
    put: (url, body) => body.feedback === 'bad' && state.puts.length === 1
      ? new Promise((resolve, reject) => { rejectA = reject; })
      : Promise.resolve({}),
  });
  const handleFeedback = compile(findVariable('handleFeedback'), context);
  const requestA = handleFeedback('a1', 'bad');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(state.pendingId, 'a1');

  await handleFeedback('b1', 'bad');
  assert.equal(state.pendingId, 'b1');
  rejectA(Object.assign(new Error('failed'), { response: { status: 500 } }));
  await requestA;

  // 理由欄が画面に出る条件は、その回答の評価が 👎 で、かつ開いている ID がその回答であること
  // （ChatMessageFeedback の feedback === 'bad' && panelOpen。panelOpen は pendingBadMessageId === message.id）
  const panelShown = (id) => state.messages.find((m) => m.id === id)?.feedback === 'bad' && state.pendingId === id;
  assert.equal(panelShown('b1'), true);
  // 戻すのは失敗した A の行だけ
  assert.equal(state.messages.find((m) => m.id === 'a1').feedback, null);
});

test('useAnswerFeedback: 送れなかった時は評価の前の行へ戻し、失敗を案内する（401 でもログイン画面へ移らない）', async () => {
  const { context, state, original } = feedbackContext({ put: async () => { throw Object.assign(new Error('failed'), { response: { status: 401 } }); } });
  await compile(findVariable('handleFeedback'), context)('a1', 'bad');
  assert.equal(state.messages[0], original);
  assert.equal(state.pendingId, null);
  assert.deepEqual(JSON.parse(JSON.stringify(state.toasts)), [{ message: '評価の送信に失敗しました。もう一度お試しください。', variant: 'error' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.busy)), {});
  assert.equal(/handleAuthenticationError|router/u.test(hookSource), false);
});

test('useAnswerFeedback: 送れなかった時のログに、認証ヘッダーと補足の文を出さない', async () => {
  const logged = [];
  // axios のエラーと同じ形: config に、送った認証ヘッダーと本文（補足）が入る
  // message と statusText は自由な文字列なので、ここにも合成の秘密の文字を入れて、出ないことを見る
  const failure = Object.assign(new Error('synthetic-user@example.invalid 合成の補足の文'), {
    code: 'ERR_BAD_RESPONSE',
    config: {
      headers: { Authorization: 'Bearer synthetic-token' },
      data: JSON.stringify({ sessionId: 'synthetic-session', feedback: 'bad', reason: 'wrong_doc', comment: '合成の補足の文' }),
    },
    request: { _header: 'Authorization: Bearer synthetic-token' },
    response: {
      status: 500, statusText: '合成の補足の文 synthetic-token',
      data: { echoed: '合成の補足の文' },
      config: { headers: { Authorization: 'Bearer synthetic-token' } },
    },
  });
  const { context, state } = feedbackContext({ put: async () => { throw failure; } });
  context.console = { error: (...args) => logged.push(args) };
  await compile(findVariable('handleFeedback'), context)('a1', 'bad', 'wrong_doc', '合成の補足の文');

  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(logged[0])), ['Error submitting feedback:', { status: 500, code: 'ERR_BAD_RESPONSE' }]);
  // エラーそのものを渡していない（渡すと、ブラウザのコンソールで config をたどれる）
  assert.equal(logged[0].includes(failure), false);
  const text = JSON.stringify(logged);
  assert.equal(text.includes('synthetic-token'), false);
  assert.equal(text.includes('合成の補足の文'), false);
  assert.equal(text.includes('example.invalid'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.toasts)), [{ message: '評価の送信に失敗しました。もう一度お試しください。', variant: 'error' }]);

  // 識別子の形でない code と、数値でない status は出さない（トークンの取得の失敗など、axios 以外のエラー）
  const loose = feedbackContext({ put: async () => { throw Object.assign(new Error('x'), { code: 'synthetic-user@example.invalid', response: { status: 'synthetic-token' } }); } });
  loose.context.console = { error: (...args) => logged.push(args) };
  await compile(findVariable('handleFeedback'), loose.context)('a1', 'good');
  assert.deepEqual(JSON.parse(JSON.stringify(logged[1])), ['Error submitting feedback:', {}]);

  // Error でないものが投げられても落ちない
  const odd = feedbackContext({ put: async () => { throw null; } });
  odd.context.console = { error: (...args) => logged.push(args) };
  await compile(findVariable('handleFeedback'), odd.context)('a1', 'good');
  assert.deepEqual(JSON.parse(JSON.stringify(odd.state.toasts)), [{ message: '評価の送信に失敗しました。もう一度お試しください。', variant: 'error' }]);
});

test('useAnswerFeedback: 会話が無い時・送信中の回答には送らない', async () => {
  const noSession = feedbackContext({ put: async () => ({}) });
  await compile(findVariable('handleFeedback'), { ...noSession.context, currentSession: null })('a1', 'good');
  assert.deepEqual(noSession.state.puts, []);

  const busy = feedbackContext({ put: async () => ({}) });
  await compile(findVariable('handleFeedback'), { ...busy.context, feedbackBusyIds: { a1: true } })('a1', 'good');
  assert.deepEqual(busy.state.puts, []);
});

test('useAnswerFeedback: 「補足を送る」は書きかけの補足を送り、空なら送らない。理由を選んだ時も補足を一緒に送る', async () => {
  const run = async (name, pendingBadComment, ...args) => {
    const { context, state } = feedbackContext({ put: async () => ({}) });
    const handleFeedback = compile(findVariable('handleFeedback'), context);
    await compile(findVariable(name), { ...context, handleFeedback, pendingBadComment })(...args);
    return JSON.parse(JSON.stringify(state.puts));
  };
  assert.deepEqual(await run('handleBadCommentOnly', ' 旧版です ', 'a1'), [{
    url: 'https://chat.invalid/chat/messages/a1/feedback',
    body: { sessionId: 'synthetic-session', feedback: 'bad', comment: '旧版です' },
    auth: 'Bearer synthetic-token',
  }]);
  assert.deepEqual(await run('handleBadCommentOnly', '   ', 'a1'), []);
  assert.deepEqual((await run('handleBadReason', '旧版です', 'a1', 'wrong_doc'))[0].body, {
    sessionId: 'synthetic-session', feedback: 'bad', reason: 'wrong_doc', comment: '旧版です',
  });
  // フックは、画面が使う状態と処理をすべて返す
  assert.match(hookSource, /return \{\s*pendingBadMessageId, setPendingBadMessageId, pendingBadComment, setPendingBadComment, feedbackBusyIds,\s*handleFeedback, handleBadReason, handleBadCommentOnly, openBadReasonPanel,\s*\};/u);
});
