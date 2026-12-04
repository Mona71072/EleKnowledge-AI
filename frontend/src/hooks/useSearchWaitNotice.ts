import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SEARCH_WAIT_NOTICE_AFTER_MS, isSearchWaitNoticeTarget, isSearchedResponse, searchWaitNotice,
} from '@/lib/search-wait-notice.mjs';

interface SearchWaitNoticeInput {
  loading: boolean;
  isLawMode: boolean;
  /** じっくり調べるの受付中は出さない */
  isResearch: boolean;
}

interface SearchWaitNotice {
  /** 「考え中...」の下に添える案内（出さないときは空文字） */
  text: string;
  /** 回答が返ったときに呼ぶ。KB を検索した回答なら、その時刻を覚える */
  recordAnswer: (responseType: string | undefined) => void;
}

/**
 * 10 分以上あいた後の最初の質問で、6 秒を超えても回答が返らないときだけ、検索の待ちの案内を出す。
 * 条件の中身は lib/search-wait-notice.mjs（#285）。
 */
export function useSearchWaitNotice({ loading, isLawMode, isResearch }: SearchWaitNoticeInput): SearchWaitNotice {
  const [text, setText] = useState('');
  const lastSearchedAnswerAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!loading || isResearch) return;
    const target = isSearchWaitNoticeTarget({
      isLawMode, lastSearchedAnswerAt: lastSearchedAnswerAtRef.current, sentAt: Date.now(),
    });
    if (!target) return;
    const timer = setTimeout(() => setText(searchWaitNotice(SEARCH_WAIT_NOTICE_AFTER_MS)), SEARCH_WAIT_NOTICE_AFTER_MS);
    return () => { clearTimeout(timer); setText(''); };
  }, [loading, isLawMode, isResearch]);

  const recordAnswer = useCallback((responseType: string | undefined) => {
    if (isSearchedResponse(responseType)) lastSearchedAnswerAtRef.current = Date.now();
  }, []);

  return { text, recordAnswer };
}
