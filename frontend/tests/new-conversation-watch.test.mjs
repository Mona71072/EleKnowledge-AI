import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import {
  CHAT_PENDING_KEY, CHAT_SAVE_WINDOW_MS, NEW_CONVERSATION_WATCH_INTERVAL_MS, SENPAI_PENDING_KEY,
  SENPAI_SAVE_WINDOW_MS, SENPAI_WATCH_INTERVAL_MS, browserSessionStorage, createNewConversationTracker,
} from '../src/lib/new-conversation-watch.mjs';

// 新しい会話の見張り（全部のチャットに共通）。
// 前半は印の持ち方（lib/new-conversation-watch.mjs）。後半は「送信の経路を足した時に、見張りを付け忘れない」ための番人。

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('印: 送信から見込みの時間の中なら、確かめ直す対象と残りの回数を返し、印を消す', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  assert.equal(tracker.take(), null); // 送っていなければ何も無い

  tracker.note('normal');
  now += 20_000; // 送ってから 20 秒後に、会話を離れた
  assert.deepEqual(tracker.take(), {
    scope: 'normal',
    attempts: (CHAT_SAVE_WINDOW_MS - 20_000) / NEW_CONVERSATION_WATCH_INTERVAL_MS, // 残り 100 秒 = 5 秒おきに 20 回
    remainingMs: CHAT_SAVE_WINDOW_MS - 20_000,
  });
  assert.equal(tracker.take(), null); // 同じ送信で 2 回は返さない

  tracker.note('law');
  tracker.clear(); // 会話が画面で確定した
  assert.equal(tracker.take(), null);
});

test('印: 期限を過ぎた印・時計が戻された印・形の違う対象は使わない', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  tracker.note('normal');
  now += CHAT_SAVE_WINDOW_MS; // ちょうど期限
  assert.equal(tracker.take(), null);

  tracker.note('normal');
  now -= 60_000; // 端末の時計が戻された（印が先の時刻になる）
  assert.equal(tracker.take(), null);

  for (const scope of ['', 'a b', '../x', 'x'.repeat(65), null, 12, { scope: 'normal' }]) {
    tracker.note(scope);
    assert.equal(tracker.take(), null, String(scope));
  }
});

test('印: sessionStorage に置き、別の入れ物（画面を開き直した後）からも読める。置くのは対象と時刻だけ', () => {
  let now = 5_000_000;
  const storage = fakeStorage();
  createNewConversationTracker({ storage, now: () => now }).note('normal');
  assert.deepEqual([...storage.map.keys()], [CHAT_PENDING_KEY]);
  assert.deepEqual(JSON.parse(storage.map.get(CHAT_PENDING_KEY)), { scope: 'normal', sentAt: 5_000_000 });

  now += 10_000;
  const reopened = createNewConversationTracker({ storage, now: () => now });
  assert.equal(reopened.peek().scope, 'normal'); // peek は消さない
  assert.equal(storage.map.size, 1);
  assert.equal(reopened.take().remainingMs, CHAT_SAVE_WINDOW_MS - 10_000);
  assert.equal(storage.map.size, 0); // take は消す
});

test('印: sessionStorage の中身が壊れている・形が違う時は使わない。読み書きできない時はメモリーだけで動く', () => {
  for (const raw of ['{', '"normal"', '{"scope":"normal"}', '{"scope":"a b","sentAt":1}', '{"scope":"normal","sentAt":"1"}', 'null']) {
    const storage = fakeStorage({ [CHAT_PENDING_KEY]: raw });
    assert.equal(createNewConversationTracker({ storage, now: () => 1 }).take(), null, raw);
  }
  const broken = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  const tracker = createNewConversationTracker({ storage: broken, now: () => 1 });
  tracker.note('normal');
  assert.equal(tracker.take().scope, 'normal');
  assert.equal(tracker.take(), null);
});

test('印: 先輩チャットは、会話の ID を対象に、別の名前・長い期限・広い間隔で置く', () => {
  const storage = fakeStorage();
  const id = '11111111-1111-4111-8111-111111111111';
  const tracker = createNewConversationTracker({
    storage, key: SENPAI_PENDING_KEY, windowMs: SENPAI_SAVE_WINDOW_MS, intervalMs: SENPAI_WATCH_INTERVAL_MS, now: () => 0,
  });
  tracker.note(id);
  assert.deepEqual([...storage.map.keys()], [SENPAI_PENDING_KEY]);
  assert.deepEqual(tracker.peek(), { scope: id, attempts: SENPAI_SAVE_WINDOW_MS / SENPAI_WATCH_INTERVAL_MS, remainingMs: SENPAI_SAVE_WINDOW_MS });
  assert.notEqual(SENPAI_PENDING_KEY, CHAT_PENDING_KEY);
});

test('browserSessionStorage: window が無い時・触ると例外になる時は null', (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => { if (prior) Object.defineProperty(globalThis, 'window', prior); else delete globalThis.window; });
  delete globalThis.window;
  assert.equal(browserSessionStorage(), null);
  const storage = fakeStorage();
  globalThis.window = { sessionStorage: storage };
  assert.equal(browserSessionStorage(), storage);
  globalThis.window = { get sessionStorage() { throw new Error('SecurityError'); } };
  assert.equal(browserSessionStorage(), null);
});

// --- 番人: チャットの経路を足した・変えた時に、見張りを付け忘れない ---
//
// サーバーは、質問と回答を、回答ができた後にまとめて保存する。新しい会話で質問を送り、回答が届く前に画面が
// その会話を離れると、会話は後から保存されるのに、一覧は取り直されず、利用者は会話を見つけられない。
// 決まりは docs/design-2026-11-20-rag-streaming.md の 5.1。

const SRC = new URL('../src/', import.meta.url);
const read = (path) => readFileSync(new URL(path, SRC), 'utf8');

function sourceFiles(dir = '') {
  const found = [];
  for (const entry of readdirSync(new URL(dir, SRC), { withFileTypes: true })) {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) found.push(...sourceFiles(`${path}/`));
    else if (/\.(ts|tsx|mjs)$/u.test(entry.name) && !entry.name.endsWith('.d.mts')) found.push(path);
  }
  return found;
}

/**
 * 回答を作る API（/rag/…）に触るファイルと、新しい会話の見張りとの関係。
 * ここに無いファイルが /rag/ を呼ぶと、下のテストが落ちる。足す時は、次のどれかを書く:
 *   - 新しい会話を作り得る送信なら、どの入口・出口で見張っているか（無ければ 5.1 のとおりに付ける）
 *   - 会話を作らないなら、その理由
 */
const RAG_API_FILES = {
  'app/chat/page.tsx': '/chat の送信（同期・じっくり調べる）。送る前に issueRequestId、離れる時に detachStream を通る（下のテスト）',
  'hooks/useRagStream.ts': '/chat のストリーミングの送信と、見張りの本体（issueRequestId・detachStream・resumeNewConversationWatch）',
  'lib/rag-stream.mjs': 'ストリームを読む道具。送信の経路は hooks/useRagStream.ts',
  'lib/chat-send-error.mjs': '送信の失敗の案内の文だけ（説明に API の名前が出る）。送信はしない',
  'lib/knowledge-research.mjs': '先輩チャットの技術の検索（POST /rag/query）。相談の一覧は hooks/useSenpaiHistory.ts が確かめ直す（下のテスト）',
  'lib/knowledge-senpai-research.mjs': '先輩チャットの調査のジョブ。同じく hooks/useSenpaiHistory.ts',
  'lib/knowledge-senpai-synthesis.mjs': '保存済みの相談の回答をまとめる。新しい会話は作らない',
  'lib/knowledge-senpai-field-report.mjs': '現場からの報告の送信。会話は作らない',
  'lib/knowhow-rewrite-client.mjs': 'ノウハウの文の書き直し。会話は作らない',
  'lib/answer-evidence.mjs': '回答の根拠の表示用の変換。送信はしない',
  'lib/research-answer-format.mjs': '調査の回答の表示用の変換。送信はしない',
  'lib/documents.ts': '資料を開く URL。送信はしない',
};

test('番人: /rag/ の API に触るファイルは、見張りとの関係を書いた一覧にある（新しいチャットの経路の足し忘れを止める）', () => {
  const touching = sourceFiles().filter((path) => read(path).includes('/rag/')).sort();
  const unknown = touching.filter((path) => !(path in RAG_API_FILES));
  assert.deepEqual(unknown, [], [
    `回答を作る API（/rag/…）を呼ぶファイルが増えました: ${unknown.join(', ')}`,
    '新しい会話を作り得る送信なら、会話を離れた後も一覧を確かめ直す見張りを付けてください',
    '（docs/design-2026-11-20-rag-streaming.md の 5.1、lib/new-conversation-watch.mjs）。',
    '付けた・要らないと分かったら、このテストの RAG_API_FILES に、ファイルと理由を足します。',
  ].join('\n'));
  const gone = Object.keys(RAG_API_FILES).filter((path) => !touching.includes(path));
  assert.deepEqual(gone, [], `もう /rag/ を呼ばないファイルは、RAG_API_FILES から外します: ${gone.join(', ')}`);
});

/** 名前の付いた関数（const name = …）の本文を、次の同じ字下げの定義の手前まで切り出す。 */
function bodyOf(source, name) {
  const start = source.indexOf(`  const ${name} = `);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const next = source.indexOf('\n  const ', start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

test('番人: /chat の送信は 1 つの関数にまとまり、どのモードも、送る前に issueRequestId（新しい会話の印）を通る', () => {
  const page = read('app/chat/page.tsx');
  const send = bodyOf(page, 'handleSendMessage');
  const issued = send.indexOf('issueRequestId()');
  assert.notEqual(issued, -1);
  // 回答を作る送信（POST）は、同期・じっくり調べる・ストリーミングの 3 つ。どれも handleSendMessage の中で、印の後にある
  const sends = ['axios.post(`${RESEARCH_API_URL}/rag/research`', 'axios.post(`${API_URL}/rag/query`', 'runStream('];
  for (const call of sends) {
    assert.equal(page.split(call).length - 1, 1, `${call} は 1 か所だけ（送信の経路を足したら、印を通ることを確かめて、ここに足す）`);
    assert.ok(send.indexOf(call) > issued, `${call} は issueRequestId() の後で呼ぶ`);
  }
  assert.equal(page.split('axios.post(').length - 1, 2, 'チャットの画面の POST は、上の 2 つだけ');
});

test('番人: /chat で会話を離れる所（別の会話を開く・新しいチャット）は detachStream を通り、画面を開いた時は見張りを続ける', () => {
  const page = read('app/chat/page.tsx');
  assert.match(bodyOf(page, 'fetchSessionMessages'), /\n\s+detachStream\(\);/u);
  const fresh = bodyOf(page, 'handleNewSession');
  assert.match(fresh, /\n\s+detachStream\(\);/u);
  // 開いている会話を外す所は「新しいチャット」だけ（別の所で外すなら、detachStream を通す）
  assert.equal(page.split('setCurrentSession(null)').length - 1, 1);
  assert.ok(fresh.includes('setCurrentSession(null)'));
  // 画面を開いた時（ほかの画面から戻った・読み込み直した）
  assert.match(page, /await fetchSessions\(initialMode\);\r?\n\s+resumeNewConversationWatch\(\);/u);
});

test('番人: hook は、送信の入口で印を付け、会話を離れる時に確かめ直しを始める', () => {
  const hook = read('hooks/useRagStream.ts');
  const issue = bodyOf(hook, 'issueRequestId');
  assert.match(issue, /newConversation\(\)\.note\(latestRef\.current\.ragMode\)/u);
  const detach = bodyOf(hook, 'detachStream');
  assert.match(detach, /if \(latestRef\.current\.currentSession\) newConversation\(\)\.clear\(\);\r?\n\s+else watchPendingNewConversation\(\);/u);
  // 読み直し自身の読み込み直し（同じ会話のまま）では、離れた扱いにしない
  assert.ok(detach.indexOf('if (ownReloadRef.current) return;') < detach.indexOf('watchPendingNewConversation()'));
  assert.equal(hook.split('readRagStream(').length - 1, 1, 'ストリーミングの送信は 1 か所だけ');
  // 移った後の確かめ直しは、画面を別の会話へ移しても止めない
  assert.match(bodyOf(hook, 'watchPendingNewConversation'), /isCurrent: \(\) => true,/u);
});

test('番人: 先輩チャットは、実行中の相談に印を付け、手放した相談が一覧に出るまで確かめ直す', () => {
  const hook = read('hooks/useSenpaiHistory.ts');
  assert.match(hook, /senpaiTracker\(trackerRef\)\.note\(snapshot\.conversationId\)/u);
  assert.match(hook, /snapshot\.conversationId !== runningId\.current\) awaited\.current = pendingConversation\(trackerRef\)/u);
  assert.match(hook, /awaited\.current = pendingConversation\(trackerRef\); \/\/ 前にこの画面を離れた時に実行中だった相談/u);
  // 先輩チャットの画面は、この hook で相談の一覧を持つ
  assert.match(read('components/knowledge/KnowledgeSenpaiChat.tsx'), /useSenpaiHistory\(/u);
});
