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

test('印: 画面にいる送信を手放すと、確かめ直す対象と期限（送信から見込みの時間まで）を返し、期限まで残す', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  assert.deepEqual(tracker.leave(), []); // 送っていなければ何も無い

  tracker.note('normal');
  assert.deepEqual(tracker.waiting(), []); // 画面が回答を待っている間は、確かめ直さない
  now += 20_000; // 送ってから 20 秒後に、会話を離れた
  assert.deepEqual(tracker.leave(), [{ scope: 'normal', until: 1_000_000 + CHAT_SAVE_WINDOW_MS }]);
  assert.deepEqual(tracker.leave(), [{ scope: 'normal', until: 1_000_000 + CHAT_SAVE_WINDOW_MS }]); // 何度聞いても、期限は延びない
  now = 1_000_000 + CHAT_SAVE_WINDOW_MS - 1;
  assert.equal(tracker.waiting().length, 1);
  now += 1; // ちょうど期限
  assert.deepEqual(tracker.waiting(), []);
  assert.deepEqual(tracker.leave(), []);
});

test('印: 会話が画面で確定したら、画面にいる送信だけを消す。手放した送信の期限は残す', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  tracker.note('law');
  tracker.settle(); // 回答が届いた
  assert.deepEqual(tracker.leave(), []);

  // 対象を名指しした時は、ほかの対象の「画面にいる送信」を消さない
  tracker.note('normal');
  tracker.note('law');
  tracker.settle('normal');
  assert.deepEqual(tracker.leave('law').map((item) => item.scope), ['law']);
  tracker.found('law');

  tracker.note('normal'); // 会話 A
  tracker.leave(); // A を手放した
  now += 30_000;
  tracker.note('normal'); // 同じ一覧で、会話 B を送った
  tracker.settle(); // B の回答が届いた
  assert.deepEqual(tracker.waiting(), [{ scope: 'normal', until: 1_000_000 + CHAT_SAVE_WINDOW_MS }]); // A は、まだ確かめ直す

  tracker.note('normal'); // 会話 C を送り、これも手放した
  assert.deepEqual(tracker.leave(), [{ scope: 'normal', until: 1_030_000 + CHAT_SAVE_WINDOW_MS }]); // 期限は、後の送信に合わせて延びる
});

test('印: 同じ一覧で次の送信を始めても、まだ確定していない先の送信を確かめ直す', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  tracker.note('normal'); // 先の送信は結果がまだ分からない
  now += 10_000;
  tracker.leave('normal'); // 次の送信を始める時、先の未確定送信を手放す
  tracker.note('normal'); // 同じ画面から次の送信
  tracker.settle(); // 次の送信が先に完了
  assert.deepEqual(tracker.waiting(), [{ scope: 'normal', until: 1_000_000 + CHAT_SAVE_WINDOW_MS }]);
});

test('印: 対象ごとに持ち、一覧に出た対象だけを消す（続けて手放しても、先の分を取りこぼさない）', () => {
  let now = 0;
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  const tracker = createNewConversationTracker({ key: SENPAI_PENDING_KEY, windowMs: SENPAI_SAVE_WINDOW_MS, now: () => now });
  tracker.note(a);
  tracker.leave(a);
  now += 60_000;
  tracker.note(b);
  assert.deepEqual(tracker.leave(b).map((item) => item.scope), [a, b]);
  tracker.found(b); // 後の相談が先に保存された
  assert.deepEqual(tracker.waiting(), [{ scope: a, until: SENPAI_SAVE_WINDOW_MS }]);
  tracker.settle(a); // 手放した相談には効かない
  assert.equal(tracker.waiting().length, 1);
  tracker.found(a);
  assert.deepEqual(tracker.waiting(), []);
  assert.equal(SENPAI_SAVE_WINDOW_MS / SENPAI_WATCH_INTERVAL_MS, 36); // 10 秒おきに、最大 36 回
  assert.equal(CHAT_SAVE_WINDOW_MS / NEW_CONVERSATION_WATCH_INTERVAL_MS, 24); // 5 秒おきに、最大 24 回
});

test('印: 期限を過ぎた印・時計が戻された印・形の違う対象は使わない', () => {
  let now = 1_000_000;
  const tracker = createNewConversationTracker({ now: () => now });
  tracker.note('normal');
  now += CHAT_SAVE_WINDOW_MS; // 手放す前に、送信から見込みの時間が過ぎた
  assert.deepEqual(tracker.leave(), []);

  tracker.note('normal');
  now -= 60_000; // 端末の時計が戻された（印が先の時刻になる）
  assert.deepEqual(tracker.leave(), []);

  tracker.note('normal');
  tracker.leave();
  now -= 60_000; // 手放した後に時計が戻された（期限が、見込みの時間より先になる）
  assert.deepEqual(tracker.waiting(), []);

  for (const scope of ['', 'a b', '../x', 'x'.repeat(65), null, 12, { scope: 'normal' }]) {
    tracker.note(scope);
    assert.deepEqual(tracker.leave(), [], String(scope));
  }
});

test('印: sessionStorage に置き、別の入れ物（画面を開き直した後）からも読める。置くのは対象と時刻だけ', () => {
  let now = 5_000_000;
  const storage = fakeStorage();
  createNewConversationTracker({ storage, now: () => now }).note('normal');
  assert.deepEqual([...storage.map.keys()], [CHAT_PENDING_KEY]);
  assert.deepEqual(JSON.parse(storage.map.get(CHAT_PENDING_KEY)), [{ scope: 'normal', sentAt: 5_000_000, until: null }]);

  now += 10_000;
  const reopened = createNewConversationTracker({ storage, now: () => now });
  assert.deepEqual(reopened.leave(), [{ scope: 'normal', until: 5_000_000 + CHAT_SAVE_WINDOW_MS }]); // 期限は、開き直しても延びない
  assert.deepEqual(JSON.parse(storage.map.get(CHAT_PENDING_KEY)), [{ scope: 'normal', sentAt: null, until: 5_000_000 + CHAT_SAVE_WINDOW_MS }]);
  // 確かめ直しの途中で、もう一度開き直しても続けられる
  assert.equal(createNewConversationTracker({ storage, now: () => now }).leave().length, 1);
  now = 5_000_000 + CHAT_SAVE_WINDOW_MS;
  assert.deepEqual(reopened.waiting(), []);
  assert.equal(storage.map.size, 0); // 期限を過ぎたら消す
});

test('印: sessionStorage の中身が壊れている・形が違う時は使わない。読み書きできない時はメモリーだけで動く', () => {
  const broken = [
    '{', '"normal"', '{"scope":"normal","sentAt":1}', 'null', '[null]', '[{"scope":"normal"}]', '[{"scope":"a b","sentAt":1}]',
    '[{"scope":"normal","sentAt":"1"}]', '[{"scope":"normal","sentAt":null,"until":"9"}]',
    '[{"scope":"normal","sentAt":null,"until":999999999}]', // 期限が、見込みの時間より先
  ];
  for (const raw of broken) {
    const storage = fakeStorage({ [CHAT_PENDING_KEY]: raw });
    assert.deepEqual(createNewConversationTracker({ storage, now: () => 1 }).leave(), [], raw);
  }
  // 数が多すぎる時は、新しい方から決まった数だけを使う
  const many = Array.from({ length: 30 }, (_, index) => ({ scope: `s${index}`, sentAt: 1, until: null }));
  const crowded = createNewConversationTracker({ storage: fakeStorage({ [CHAT_PENDING_KEY]: JSON.stringify(many) }), now: () => 1 });
  assert.deepEqual(crowded.leave().map((item) => item.scope), ['s22', 's23', 's24', 's25', 's26', 's27', 's28', 's29']);

  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  const tracker = createNewConversationTracker({ storage: denied, now: () => 1 });
  tracker.note('normal');
  assert.deepEqual(tracker.leave().map((item) => item.scope), ['normal']);
  tracker.found('normal');
  assert.deepEqual(tracker.leave(), []);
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
  assert.match(issue, /tracker\.leave\(mode\);\r?\n\s+tracker\.note\(mode\)/u);
  assert.match(issue, /watchWaitingConversations\(tracker\.waiting\(\)\)/u);
  const detach = bodyOf(hook, 'detachStream');
  assert.match(detach, /if \(latestRef\.current\.currentSession\) newConversation\(\)\.settle\(\);\r?\n\s+else watchLeftConversations\(\);/u);
  // 読み直し自身の読み込み直し（同じ会話のまま）では、離れた扱いにしない
  assert.ok(detach.indexOf('if (ownReloadRef.current) return;') < detach.indexOf('watchLeftConversations()'));
  assert.equal(hook.split('readRagStream(').length - 1, 1, 'ストリーミングの送信は 1 か所だけ');
  // 「止める」・途切れた時（新しい会話）も、確かめ直しを始める
  assert.match(bodyOf(hook, 'runStream'), /if \(!currentSession\) \{[\s\S]*?watchLeftConversations\(\)/u);
  // 移った後の確かめ直しは、画面の世代（別の会話へ移ったか）では止めない。止めるのは、期限と、画面が無くなった時
  const watch = bodyOf(hook, 'watchWaitingConversations');
  assert.match(watch, /isCurrent: \(\) => aliveRef\.current,\s+shouldContinue: \(\) => tracker\.waiting\(\)\.some\(/u);
  // 画面に結び付いた確かめ直し（504・受付未確認）も、印があれば同じ確かめ直しに任せる
  assert.match(bodyOf(hook, 'refreshSessionList'), /if \(watchLeftConversations\(\)\) return;/u);
  assert.ok(!watch.includes('view.generation()'));
});

test('番人: 先輩チャットは、実行中の相談に印を付け、手放した相談が一覧に出るまで確かめ直す', () => {
  const hook = read('hooks/useSenpaiHistory.ts');
  assert.match(hook, /tracker\.note\(snapshot\.conversationId\)/u);
  assert.match(hook, /snapshot\.conversationId !== runningId\.current\) tracker\.leave\(runningId\.current\)/u);
  assert.match(hook, /senpaiTracker\(trackerRef\)\.leave\(\); \/\/ 前にこの画面を離れた時に実行中だった相談/u);
  assert.match(hook, /tracker\.found\(scope\)/u);
  // 先輩チャットの画面は、この hook で相談の一覧を持つ
  assert.match(read('components/knowledge/KnowledgeSenpaiChat.tsx'), /useSenpaiHistory\(/u);
});
