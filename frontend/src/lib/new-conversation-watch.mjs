/**
 * 新しい会話の見張り（全部のチャットに共通）。
 *
 * サーバーは、質問と回答を、回答ができた後にまとめて保存する。新しい会話で質問を送り、回答が画面に届く前に
 * 画面がその会話を離れると（別の会話を開く・「新しいチャット」を押す・ほかの画面へ行って戻る・読み込み直す）、
 * 会話は後から保存されるのに、会話の一覧はもう取り直されない。利用者は、読み込み直すまでその会話を見つけられない。
 *
 * ここでは「新しい会話で質問を送った」ことを覚え、離れた時に、あとどれだけ一覧を確かめ直せばよいかを返す。
 * 一覧を確かめ直す処理そのものは、チャットごとに持つ（/chat は hooks/useRagStream.ts、先輩チャットは
 * hooks/useSenpaiHistory.ts）。
 *
 * 新しいチャットの経路を足す時の決まりは、docs/design-2026-11-20-rag-streaming.md の 5.1 と、
 * tests/new-conversation-watch.test.mjs の「番人」（送信の経路の一覧。足し忘れると CI が落ちる）。
 */

/** 一覧を確かめ直す間隔（ミリ秒）。/chat は、会話の ID だけを読む軽い確認を使う。 */
export const NEW_CONVERSATION_WATCH_INTERVAL_MS = 5000;

/** 先輩チャットの間隔（ミリ秒）。一覧をそのまま読むので、/chat より間をあける。 */
export const SENPAI_WATCH_INTERVAL_MS = 10000;

/**
 * /chat（通常・法令・じっくり調べる）: 送信から、サーバーが会話を保存し終えるまでに見込む最長の時間（ミリ秒）。
 * ストリーム用の Lambda の制限時間（120 秒。infrastructure/sam/phase2-template.yaml の RagStreamLambdaTimeout）に合わせる。
 * 同期の回答は、直近 30 日の 99% 点が 51 秒（同じ箇所の説明）。じっくり調べるは、受付の時点で会話が保存される。
 */
export const CHAT_SAVE_WINDOW_MS = 120000;

/**
 * 先輩チャット: 同じく最長の時間（ミリ秒）。調査のジョブは、起動待ち 120 秒＋実行 180 秒＋余裕で、
 * 同時実行のロックの有効期限（360 秒）と同じ（lib/research-polling.mjs）。
 */
export const SENPAI_SAVE_WINDOW_MS = 360000;

/** 印を置く場所（タブごとの sessionStorage）の名前。中身は、対象（モードか会話の ID）と送信の時刻だけ。 */
export const CHAT_PENDING_KEY = 'eleknowledge.pendingNewConversation.chat';
export const SENPAI_PENDING_KEY = 'eleknowledge.pendingNewConversation.senpai';

/** 対象として受け付ける文字（モードの名前か UUID）。sessionStorage の中身は、読む時に必ず確かめる。 */
const SCOPE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * このタブの sessionStorage。使えない時（サーバー側の描画・保存を止めている設定・テスト）は null。
 * @returns {Storage | null}
 */
export function browserSessionStorage() {
  try {
    return globalThis.window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * 「新しい会話で質問を送った」印を持つ。
 *
 * 印はメモリーと sessionStorage の両方に置く。sessionStorage に置くのは、チャットの画面からいったん離れて
 * 戻った時・読み込み直した時にも、確かめ直しを続けるため。使えなければメモリーだけで動く。
 *
 * @param {object} [options]
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null} [options.storage]
 * @param {string} [options.key]
 * @param {number} [options.windowMs] 送信から、会話が保存され終えるまでに見込む最長の時間
 * @param {number} [options.intervalMs] 一覧を確かめ直す間隔
 * @param {() => number} [options.now]
 */
export function createNewConversationTracker({
  storage = null, key = CHAT_PENDING_KEY, windowMs = CHAT_SAVE_WINDOW_MS,
  intervalMs = NEW_CONVERSATION_WATCH_INTERVAL_MS, now = () => Date.now(),
} = {}) {
  let memory = null;

  const valid = (value) => Boolean(value) && typeof value === 'object'
    && typeof value.scope === 'string' && SCOPE_PATTERN.test(value.scope)
    && typeof value.sentAt === 'number' && Number.isFinite(value.sentAt);

  const read = () => {
    if (storage) {
      try {
        const raw = storage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (valid(parsed)) return { scope: parsed.scope, sentAt: parsed.sentAt };
        }
      } catch {
        // 読めない・壊れている時は、メモリーの印を使う
      }
    }
    return memory;
  };

  const write = (value) => {
    memory = value;
    if (!storage) return;
    try {
      if (value) storage.setItem(key, JSON.stringify(value));
      else storage.removeItem(key);
    } catch {
      // 保存できない時（容量・設定）は、メモリーの印だけで動く
    }
  };

  /** 印から、確かめ直す対象と残りを作る（期限を過ぎた印と、時計が戻されて先の時刻になった印は null）。 */
  const pendingOf = (pending) => {
    if (!valid(pending)) return null;
    const remainingMs = pending.sentAt + windowMs - now();
    if (!(remainingMs > 0) || remainingMs > windowMs) return null;
    return { scope: pending.scope, attempts: Math.ceil(remainingMs / intervalMs), remainingMs };
  };

  return {
    /**
     * 新しい会話で質問を送った。
     * @param {string} scope 一覧の種類（/chat はモード）か、会話の ID（先輩チャット）
     */
    note(scope) {
      if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) return;
      write({ scope, sentAt: now() });
    },
    /** 会話が画面で確定した・受け付けられなかった（確かめ直さなくてよい）。 */
    clear() {
      write(null);
    },
    /**
     * 画面がその会話を離れた・画面を開き直した。印があり、まだ保存され得る時間の中なら、確かめ直す対象と
     * 残りを返す。印は消す（同じ送信で 2 回は確かめ直さない）。
     * @returns {{ scope: string, attempts: number, remainingMs: number } | null}
     */
    take() {
      const pending = pendingOf(read());
      write(null);
      return pending;
    },
    /**
     * take と同じ中身を、印を消さずに返す。確かめ直しの途中で画面を離れても、戻った時に続けられるようにしたい時に使う
     * （見つかった時・期限を過ぎた時に、呼び出し側が clear で消す）。
     * @returns {{ scope: string, attempts: number, remainingMs: number } | null}
     */
    peek() {
      return pendingOf(read());
    },
  };
}
