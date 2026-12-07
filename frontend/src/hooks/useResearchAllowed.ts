'use client';

import { useEffect, useState } from 'react';
import { getUserInfo } from '@/lib/auth-helpers';
import { canUseResearch, researchModeSetting } from '@/lib/research-sources.mjs';

/** 「じっくり調べる」の画面の設定。off・beta（開発中の表示つき）・on */
export const RESEARCH_MODE_SETTING = researchModeSetting(process.env.NEXT_PUBLIC_RESEARCH_MODE);

/**
 * いまの利用者が「じっくり調べる」を使えるか（調査 API は管理者だけ。research_api.py）。
 * 画面を開いた直後の処理（URL からの指定・実行中の調査の再開）で、フックの値を待たずに確かめるために使う。
 */
export async function isResearchAllowedNow(): Promise<boolean> {
  if (RESEARCH_MODE_SETTING === 'off') return false;
  return canUseResearch(RESEARCH_MODE_SETTING, Boolean((await getUserInfo())?.isAdmin));
}

/**
 * この利用者の画面に「じっくり調べる」を出すか。
 *
 * ID トークンのグループを 1 回だけ確かめる。分かるまでは false（選択肢を出さず、調査 API も呼ばない）。
 * SECURITY: ここは、使えない人に選択肢を見せないための判定。守るのはサーバー側で、管理者以外には 403 を返す。
 */
export function useResearchAllowed(): boolean {
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (RESEARCH_MODE_SETTING === 'off') return undefined;
    let active = true;
    getUserInfo().then((info) => {
      if (active) setIsAdmin(Boolean(info?.isAdmin));
    }).catch(() => {
      if (active) setIsAdmin(false);
    });
    return () => { active = false; };
  }, []);
  return canUseResearch(RESEARCH_MODE_SETTING, isAdmin);
}
