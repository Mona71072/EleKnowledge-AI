'use client';

import { useEffect, useState } from 'react';
import { getUserInfo } from '@/lib/auth-helpers';
import { gapOriginRef, storeKnowledgeGapRequest } from '@/lib/knowledge-gap-request.mjs';

/**
 * 見つからなかった回答を、ノウハウカードの調査候補として管理画面へ渡す（管理者だけ）。
 * 入口のフラグ（NEXT_PUBLIC_ENABLE_KNOWLEDGE_WORKBENCH）がオンで、管理者のときだけ canOpen が true になる。
 *
 * @param onOpened 渡せたとき（管理画面へ移る）
 * @param onFailed 渡せなかったとき（案内を出す）
 */
export function useOfficialKbGap(onOpened: () => void, onFailed: () => void) {
  const [canOpenOfficialKbGap, setCanOpenOfficialKbGap] = useState(false);
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_ENABLE_KNOWLEDGE_WORKBENCH !== 'true') return undefined;
    let active = true;
    getUserInfo().then((info) => {
      if (active) setCanOpenOfficialKbGap(Boolean(info?.isAdmin));
    }).catch(() => {
      if (active) setCanOpenOfficialKbGap(false);
    });
    return () => { active = false; };
  }, []);

  // 未回答の回答を指すのは messageId の SHA-256 だけ。質問文・会話 ID は持ち出さない。
  const openOfficialKbGap = async (messageId: string) => {
    const originRef = await gapOriginRef(messageId);
    if (!originRef || !storeKnowledgeGapRequest({ kind: 'official_kb', intakeKind: 'not_found', originRef })) {
      onFailed();
      return;
    }
    onOpened();
  };

  return { canOpenOfficialKbGap, openOfficialKbGap };
}
