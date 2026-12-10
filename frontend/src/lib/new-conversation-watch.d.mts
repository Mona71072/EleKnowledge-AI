export declare const NEW_CONVERSATION_WATCH_INTERVAL_MS: number;
export declare const SENPAI_WATCH_INTERVAL_MS: number;
export declare const CHAT_SAVE_WINDOW_MS: number;
export declare const SENPAI_SAVE_WINDOW_MS: number;
export declare const CHAT_PENDING_KEY: string;
export declare const SENPAI_PENDING_KEY: string;

/** このタブの sessionStorage。使えない時は null */
export declare function browserSessionStorage(): Storage | null;

/** 確かめ直す対象（画面が手放した送信） */
export interface WaitingNewConversation {
  /** 一覧の種類（/chat はモード）か、会話の ID（先輩チャット） */
  scope: string;
  /** いつまで確かめ直すか（ミリ秒の時刻。送信の時刻 + 会話が保存され終えるまでに見込む最長の時間） */
  until: number;
}

export interface NewConversationTracker {
  /** 新しい会話で質問を送った（画面はその回答を待っている） */
  note(scope: string): void;
  /** 画面にいる送信の会話が、画面で確定した・受け付けられなかった。省くと、画面にいる送信の全部 */
  settle(scope?: string): void;
  /** 画面が、回答を待っている送信を手放した・画面を開き直した。確かめ直す対象の全部と期限を返す */
  leave(scope?: string): WaitingNewConversation[];
  /** 手放した送信の会話が一覧に出た */
  found(scope: string): void;
  /** 確かめ直す対象（期限の中のもの）と期限 */
  waiting(): WaitingNewConversation[];
}

export declare function createNewConversationTracker(options?: {
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  key?: string;
  windowMs?: number;
  now?: () => number;
}): NewConversationTracker;
