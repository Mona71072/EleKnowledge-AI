'use client';

import { useEffect, useRef, useState } from 'react';
import {
  SEARCH_WAIT_NOTICE_AFTER_MS, isSharedKbSearchAnswer, searchWaitNotice, shouldOfferSearchWaitNotice,
} from '@/lib/search-wait-notice.mjs';

interface SearchWaitNoticeInput {
  /** 回答を待っているか（送信から応答まで） */
  loading: boolean;
  /** 法令モードか（出さない。別のナレッジベースで、止まった後の待ちが無い） */
  isLawMode: boolean;
  /** じっくり調査の受付か（出さない。進み具合は別に表示する） */
  isResearch: boolean;
}

interface SearchWaitNotice {
  /** 「考え中...」の下に添える案内（出さないときは空文字） */
  text: string;
  /** 回答が返ったときに呼ぶ。共有のナレッジベースを検索した回答なら、その時刻を覚える */
  recordAnswer: (responseType: string | null | undefined) => void;
}

/**
 * 検索の待ちの案内を、いつ出すかを決める。チャット画面（page.tsx）から移した。
 * 出すのは、この画面で検索した回答が前に返ってから間があいた後の質問（開いて最初の質問を含む）で、
 * 待ちが一定の時間を超えたときだけ。条件の中身は lib/search-wait-notice.mjs。
 */
export function useSearchWaitNotice({ loading, isLawMode, isResearch }: SearchWaitNoticeInput): SearchWaitNotice {
  const [text, setText] = useState('');
  const lastSearchAnswerAtRef = useRef<number | null>(null);
  // いまの画面のモードと、送った時点のモード。送った後に画面のモードを変えても、待っている質問の扱いは変えない
  const modeRef = useRef({ isLawMode, isResearch });
  const sentModeRef = useRef({ isLawMode, isResearch });
  useEffect(() => { modeRef.current = { isLawMode, isResearch }; });

  useEffect(() => {
    if (!loading) return undefined;
    // 待ちが始まった時点で、この待ちで案内を出してよいかを決める
    sentModeRef.current = modeRef.current;
    const offer = shouldOfferSearchWaitNotice({
      ...sentModeRef.current, lastSearchAnswerAt: lastSearchAnswerAtRef.current, now: Date.now(),
    });
    if (!offer) return undefined;
    const timer = setTimeout(() => setText(searchWaitNotice(SEARCH_WAIT_NOTICE_AFTER_MS)), SEARCH_WAIT_NOTICE_AFTER_MS);
    return () => { clearTimeout(timer); setText(''); };
  }, [loading]);

  const recordAnswer = (responseType: string | null | undefined) => {
    const { isLawMode: sentInLawMode } = sentModeRef.current;
    if (isSharedKbSearchAnswer({ isLawMode: sentInLawMode, responseType })) lastSearchAnswerAtRef.current = Date.now();
  };

  return { text, recordAnswer };
}
