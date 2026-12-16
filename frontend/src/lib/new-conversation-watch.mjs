/**
 * 新しい会話の見張り（全部のチャットに共通）。
 *
 * サーバーは、質問と回答を、回答ができた後にまとめて保存する。新しい会話で質問を送り、回答が画面に届く前に
 * 画面がその会話を離れると（別の会話を開く・「新しいチャット」を押す・ほかの画面へ行って戻る・読み込み直す）、
 * 会話は後から保存されるのに、会話の一覧はもう取り直されない。利用者は、読み込み直すまでその会話を見つけられない。
 *
 * ここでは「新しい会話で質問を送った」ことを覚え、離れた時に、いつまで一覧を確かめ直せばよいか（期限）を返す。
 * 印は、期限を過ぎるか、会話が一覧に出るまで残す（確かめ直しの途中で読み込み直しても、続きから確かめ直せる）。
 * 一覧を確かめ直す処理そのものは、チャットごとに持つ（/chat は hooks/useRagStream.ts、先輩チャットは
 * hooks/useSenpaiHistory.ts）。
 *
 * 新しいチャットの経路を足す時の決まりは、docs/design-2026-11-20-rag-streaming.md の 5.1 と、
 * tests/new-conversation-watch.test.mjs の「番人」（送信の経路の一覧。足し忘れると CI が落ちる）。
 */

/** 一覧を確かめ直す間隔（ミリ秒）。/chat は、会話の一覧（GET /chat/sessions）を読み、画面の一覧は、新しい会話が出た時だけ入れ替える。 */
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

/** 印を置く場所（タブごとの sessionStorage）の名前。中身は、対象（モードか会話の ID）と、送信の時刻・確かめ直す期限だけ。 */
export const CHAT_PENDING_KEY = 'eleknowledge.pendingNewConversation.chat';
export const SENPAI_PENDING_KEY = 'eleknowledge.pendingNewConversation.senpai';

/** 対象として受け付ける文字（モードの名前か UUID）。sessionStorage の中身は、読む時に必ず確かめる。 */
const SCOPE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 同時に持つ印の数の上限（古いものから捨てる）。 */
const MAX_MARKS = 8;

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
 * 印は対象ごとに 1 つで、2 つの時刻を持つ。
 *   - sentAt: 画面がいま回答を待っている送信の時刻（画面にいる送信）
 *   - until:  画面が手放した送信を、いつまで確かめ直すか（手放した送信の期限 = 送信の時刻 + windowMs）
 * 対象は、/chat では一覧の種類（モード）、先輩チャットでは会話の ID。
 *
 * 印はメモリーと sessionStorage の両方に置く。sessionStorage に置くのは、チャットの画面からいったん離れて
 * 戻った時・読み込み直した時にも、確かめ直しを続けるため。使えなければメモリーだけで動く。
 *
 * @param {object} [options]
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null} [options.storage]
 * @param {string} [options.key]
 * @param {number} [options.windowMs] 送信から、会話が保存され終えるまでに見込む最長の時間
 * @param {() => number} [options.now]
 */
export function createNewConversationTracker({
  storage = null, key = CHAT_PENDING_KEY, windowMs = CHAT_SAVE_WINDOW_MS, now = () => Date.now(),
} = {}) {
  let memory = [];

  const time = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

  /** 形を確かめ、期限を過ぎた時刻・時計が戻されて先の時刻になった時刻を外す。どちらの時刻も無い印は捨てる。 */
  const clean = (list) => {
    if (!Array.isArray(list)) return [];
    const at = now();
    const marks = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.scope !== 'string' || !SCOPE_PATTERN.test(item.scope)) continue;
      if (marks.some((mark) => mark.scope === item.scope)) continue;
      let sentAt = time(item.sentAt);
      let until = time(item.until);
      if (sentAt !== null && !(sentAt <= at && at < sentAt + windowMs)) sentAt = null;
      if (until !== null && !(at < until && until <= at + windowMs)) until = null;
      if (sentAt !== null || until !== null) marks.push({ scope: item.scope, sentAt, until });
    }
    return marks.slice(-MAX_MARKS);
  };

  const read = () => {
    if (storage) {
      try {
        const raw = storage.getItem(key);
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) return clean(parsed);
      } catch {
        // 読めない・壊れている時は、メモリーの印を使う
      }
    }
    return clean(memory);
  };

  const write = (marks) => {
    memory = marks;
    if (!storage) return;
    try {
      if (marks.length > 0) storage.setItem(key, JSON.stringify(marks));
      else storage.removeItem(key);
    } catch {
      // 保存できない時（容量・設定）は、メモリーの印だけで動く
    }
  };

  /** 手放した送信（確かめ直す対象）の一覧。 */
  const waitingOf = (marks) => marks.filter((mark) => mark.until !== null).map((mark) => ({ scope: mark.scope, until: mark.until }));

  return {
    /**
     * 新しい会話で質問を送った（画面はその回答を待っている）。
     * @param {string} scope 一覧の種類（/chat はモード）か、会話の ID（先輩チャット）
     */
    note(scope) {
      if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) return;
      const marks = read();
      const prior = marks.find((mark) => mark.scope === scope);
      write([...marks.filter((mark) => mark !== prior), { scope, sentAt: now(), until: prior ? prior.until : null }]);
    },
    /**
     * 画面にいる送信の会話が、画面で確定した・受け付けられなかった（確かめ直さなくてよい）。
     * 手放した送信の期限は残す（そちらは、まだ保存されていないことがある）。
     * @param {string} [scope] 省くと、画面にいる送信の全部
     */
    settle(scope) {
      const marks = read().map((mark) => (scope === undefined || mark.scope === scope ? { ...mark, sentAt: null } : mark));
      write(marks.filter((mark) => mark.sentAt !== null || mark.until !== null));
    },
    /**
     * 画面が、回答を待っている送信を手放した（別の会話へ移った・止めた）・画面を開き直した。
     * 画面にいる送信を「手放した送信」に移し、確かめ直す対象の全部（前から手放していた分を含む）と期限を返す。
     * @param {string} [scope] 省くと、画面にいる送信の全部
     * @returns {{ scope: string, until: number }[]}
     */
    leave(scope) {
      const marks = read().map((mark) => {
        if (mark.sentAt === null || (scope !== undefined && mark.scope !== scope)) return mark;
        return { scope: mark.scope, sentAt: null, until: Math.max(mark.until ?? 0, mark.sentAt + windowMs) };
      });
      write(marks);
      return waitingOf(marks);
    },
    /**
     * 手放した送信の会話が一覧に出た（もう確かめ直さなくてよい）。
     * @param {string} scope
     */
    found(scope) {
      write(read().map((mark) => (mark.scope === scope ? { ...mark, until: null } : mark)).filter((mark) => mark.sentAt !== null || mark.until !== null));
    },
    /**
     * 確かめ直す対象（手放した送信で、期限の中のもの）と期限。期限を過ぎた印は、ここで消える。
     * @returns {{ scope: string, until: number }[]}
     */
    waiting() {
      const marks = read();
      write(marks);
      return waitingOf(marks);
    },
  };
}
