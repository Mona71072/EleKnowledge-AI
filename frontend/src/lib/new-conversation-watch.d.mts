export declare const NEW_CONVERSATION_WATCH_INTERVAL_MS: number;
export declare const SENPAI_WATCH_INTERVAL_MS: number;
export declare const CHAT_SAVE_WINDOW_MS: number;
export declare const SENPAI_SAVE_WINDOW_MS: number;
export declare const CHAT_PENDING_KEY: string;
export declare const SENPAI_PENDING_KEY: string;

/** このタブの sessionStorage。使えない時は null */
export declare function browserSessionStorage(): Storage | null;

export interface PendingNewConversation {
  /** 一覧の種類（/chat はモード）か、会話の ID（先輩チャット） */
  scope: string;
  /** 一覧を確かめ直す残りの回数 */
  attempts: number;
  /** 会話が保存され得る残りの時間（ミリ秒） */
  remainingMs: number;
}

export interface NewConversationTracker {
  /** 新しい会話で質問を送った */
  note(scope: string): void;
  /** 会話が画面で確定した・受け付けられなかった */
  clear(): void;
  /** 画面がその会話を離れた・画面を開き直した。確かめ直す対象と残りを返し、印を消す */
  take(): PendingNewConversation | null;
  /** take と同じ中身を、印を消さずに返す */
  peek(): PendingNewConversation | null;
}

export declare function createNewConversationTracker(options?: {
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  key?: string;
  windowMs?: number;
  intervalMs?: number;
  now?: () => number;
}): NewConversationTracker;
