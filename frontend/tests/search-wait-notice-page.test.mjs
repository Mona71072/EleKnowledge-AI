import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as noticeLib from '../src/lib/search-wait-notice.mjs';

const { SEARCH_IDLE_BEFORE_NOTICE_MS, SEARCH_WAIT_NOTICE_AFTER_MS, SEARCH_WAIT_NOTICE_TEXT } = noticeLib;

// 案内を出すかを決める hook（useSearchWaitNotice）を、React の代わりの小さな土台で実際に動かす。
// 画面の描画のたびに hook が呼ばれ、待ち状態（loading）が変わると効果（useEffect）が動く、という流れだけを再現する。
function mountHook() {
  const source = readFileSync(new URL('../src/hooks/useSearchWaitNotice.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const state = { now: 1_800_000_000_000 };
  const timers = new Map();
  let timerId = 0;
  const slots = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      // 依存の指定が無い効果は、描画のたびに動く
      if (previous && deps && deps.every((dep, n) => dep === previous.deps[n])) return;
      if (previous && typeof previous.cleanup === 'function') previous.cleanup();
      slots[index] = { deps, cleanup: effect() };
    },
  };
  class FakeDate extends Date {
    static now() { return state.now; }
  }
  const moduleObject = { exports: {} };
  vm.runInNewContext(outputText, {
    module: moduleObject, exports: moduleObject.exports, Date: FakeDate,
    require: (name) => (name === 'react' ? react : noticeLib),
    setTimeout: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
  });
  let props = { loading: false, isLawMode: false, isResearch: false };
  let current = null;
  const render = (next = {}) => {
    props = { ...props, ...next };
    cursor = 0;
    current = moduleObject.exports.useSearchWaitNotice(props);
    return current;
  };
  render();
  return {
    state, timers, render,
    /** 質問を送る（待ちが始まる）。置かれたタイマーの数を返す */
    send(next = {}) { render({ ...next, loading: true }); return timers.size; },
    /** 回答が返る（種類を伝えてから、待ちが終わる） */
    answer(responseType) { current.recordAnswer(responseType); render({ loading: false }); },
    /** 置かれたタイマーを時間切れにして、描画し直す */
    fire() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } return render().text; },
  };
}

test('開いて最初の質問は、6 秒を超えたら案内を出し、回答が返ったら消す', () => {
  const hook = mountHook();
  assert.equal(hook.send(), 1);
  assert.equal([...hook.timers.values()][0].ms, SEARCH_WAIT_NOTICE_AFTER_MS);
  assert.equal(hook.render().text, '', '6 秒たつまでは出さない');
  assert.equal(hook.fire(), SEARCH_WAIT_NOTICE_TEXT);
  hook.answer('pages');
  assert.equal(hook.render().text, '');
});

test('回答が返った直後の質問では出さず、10 分あいたらまた出す', () => {
  const hook = mountHook();
  hook.send();
  hook.answer('pages');
  hook.state.now += 60_000;
  assert.equal(hook.send(), 0, '1 分後の質問ではタイマーを置かない');
  hook.answer('pages');
  hook.state.now += SEARCH_IDLE_BEFORE_NOTICE_MS;
  assert.equal(hook.send(), 1, '10 分あいた後の質問ではタイマーを置く');
});

test('聞き返しの回答は検索をしていないので、次の質問でも出してよいまま', () => {
  const hook = mountHook();
  hook.send();
  hook.answer('clarify');
  hook.state.now += 60_000;
  assert.equal(hook.send(), 1);
  hook.answer('not_found');
  hook.state.now += 60_000;
  assert.equal(hook.send(), 0, '見つからなかった回答も検索はしている');
});

test('法令モードとじっくり調査の受付では出さず、法令の回答は共有のナレッジベースの検索に数えない', () => {
  const law = mountHook();
  assert.equal(law.send({ isLawMode: true }), 0);
  law.answer(undefined);
  law.state.now += 60_000;
  assert.equal(law.send({ isLawMode: false }), 1, '法令の回答の 1 分後でも、通常モードの最初の質問では出してよい');

  const research = mountHook();
  assert.equal(research.send({ isResearch: true }), 0);
});

test('回答が返る前に待ちが終わったら（失敗など）、タイマーを片付ける', () => {
  const hook = mountHook();
  assert.equal(hook.send(), 1);
  hook.render({ loading: false });
  assert.equal(hook.timers.size, 0);
  assert.equal(hook.render().text, '');
});

test('送った後に画面のモードを変えても、待っている質問の扱いは送った時点のまま', () => {
  // じっくり調査の受付を待つ間に、通常モードへ切り替える: 案内は出さない
  const research = mountHook();
  assert.equal(research.send({ isResearch: true }), 0);
  research.render({ isResearch: false });
  assert.equal(research.timers.size, 0);

  // 通常モードの質問を待つ間に、法令モードへ切り替える: タイマーは置いたまま、回答は検索した回答に数える
  const normal = mountHook();
  assert.equal(normal.send(), 1);
  normal.render({ isLawMode: true });
  assert.equal(normal.timers.size, 1);
  normal.answer('pages');
  normal.state.now += 60_000;
  assert.equal(normal.send({ isLawMode: false }), 0, '検索した回答の 1 分後なので出さない');
});

test('届いた順に出した回答（ストリーミング）も、最後まで届いたら検索した回答として時刻を覚える', () => {
  const stream = readFileSync(new URL('../src/hooks/useRagStream.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  // 伝えるのは、最後まで届いた時（done）だけ。止めた・途切れた時は伝えず、次の質問で案内を出す側に倒す
  const done = stream.slice(stream.indexOf("outcome.outcome === 'done'"), stream.indexOf('// 止めた・途切れた: 届いた分を残す'));
  assert.match(done, /options\.onAnswered\?\.\(patch\.responseType\)/);
  assert.equal(stream.split('options.onAnswered').length - 1, 1, '伝える所は 1 か所だけ');
  // 画面は、同期の回答と同じ記録の処理（recordAnswer）につなぐ
  assert.match(page, /onAnswered: searchWait\.recordAnswer/);
  assert.match(page, /searchWait\.recordAnswer\(response\.data\.responseType\)/);

  // ストリーミングで答えた 1 分後に、同期の経路に落ちた質問: 案内は出さない
  const hook = mountHook();
  hook.send();
  hook.answer('pages');
  hook.state.now += 60_000;
  assert.equal(hook.send(), 0);
});
