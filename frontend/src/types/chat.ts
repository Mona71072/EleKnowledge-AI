import type { StreamPhase } from '@/lib/rag-stream.mjs';
import type { ResearchSource } from '@/lib/research-sources.mjs';

/** チャットの検索対象（通常の資料 / 法令） */
export type ChatMode = 'normal' | 'law';

/** 回答のしかた（通常 / じっくり調べる） */
export type AnswerMode = 'normal' | 'research';

/** チャット画面の会話 1 件（利用者の質問、または回答） */
export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  /** 画面の並びの鍵。ストリーミングの回答は、途中で id が本物に替わっても描き直さないために持つ */
  clientKey?: string;
  /** ストリーミングで受け取った回答の進み具合（rag-stream.mjs）。同期の回答と履歴には無い */
  stream?: { phase: StreamPhase; label: string; notice: string };
  citations?: string[];
  responseType?: 'clarify' | 'pages' | 'not_found' | 'research';
  clarifyQuestions?: string[];
  pageCandidates?: Array<{
    documentName: string;
    category?: string;
    modelType?: string;
    pageNumber?: number;
    sourceUri: string;
    relevance: number;
    snippet?: string | null;
    lowConfidence?: boolean;
  }>;
  sourceDocuments?: Array<{
    documentName: string;
    title?: string;  // メタデータタイトル（オプション）
    sourceUri: string;
    category: string;    // Knowledge Base の実メタデータ category（例: C資料 / 据付場用図）
    modelType: string;   // 同 model_type（カンマ連結の多値文字列）
    hasImage?: boolean;  // 該当チャンクが図面などの画像だった場合 true
    pageNumber?: number;
    relevance: number;
    /** じっくりの前の回の資料（本文の資料名から開けるが、参考資料の一覧には出さない。D13） */
    round?: 'current' | 'previous';
    lawCitation?: {
      lawId: string;
      lawTitle: string;
      lawNumber: string;
      effectiveDate: string;
      provisionType: string;
      provisionReference?: string;
      sourceUrl: string;
    };
    /** 法令の出典だけ: 参照として本文の全文を取得したか（full）、一部だけか（partial）。画面は SourceDocumentList の印で出す */
    referenceCoverage?: string;
    /** 診断用の理由（complete・time_budget など）。画面には出さない */
    referenceCoverageReason?: string;
  }>;
  feedback?: 'good' | 'bad' | null;
  /** 新規: wrong_doc | unresolved | bad_answer | other。wrong_page は旧データ表示用 */
  feedbackReason?: 'wrong_doc' | 'unresolved' | 'bad_answer' | 'other' | 'wrong_page' | null;
  feedbackComment?: string | null;
}

/** 左の列に並べるチャットのセッション */
export interface Session {
  sessionId: string;
  title: string;
  createdAt: string;
  lastMessageTime: string;
  messageCount: number;
  daysUntilDeletion: number;
  ragMode?: ChatMode;
}

/** じっくり調べるの本日の回数と、選べる検索対象 */
export interface ResearchQuota {
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string;
  sources?: { available: ResearchSource[]; default: ResearchSource[] };
}
