'use client';

import { useState } from 'react';
import { getIdToken } from '@/lib/auth-helpers';
import { requestKnowledge, validateConnection, validationGrant } from '@/lib/common-knowledge.mjs';
import type { CommonKnowledgeMe } from '@/lib/common-knowledge.mjs';
import { buildGapContribution, sharingFromGrant } from '@/lib/knowledge-gap-contribution.mjs';
import type { GapIntake } from '@/lib/knowledge-gap-contribution.mjs';

type Props = { intake: GapIntake; onRegistered: () => void };

/**
 * 未回答から作るカード候補の登録。質問文は自動では送らず、管理者が入力した要約と文脈だけを送る。
 * 登録の可否と共有の許可はサーバーが決める。ここでは表示と入力の確認だけを行う。
 */
export function GapCandidateAction({ intake, onRegistered }: Props) {
  const enabled = process.env.NEXT_PUBLIC_ENABLE_COMMON_KNOWLEDGE === 'true';
  const synthetic = process.env.NEXT_PUBLIC_COMMON_KNOWLEDGE_SYNTHETIC === 'true';
  const apiUrl = process.env.NEXT_PUBLIC_COMMON_KNOWLEDGE_API_URL || '';
  const scope = process.env.NEXT_PUBLIC_COMMON_KNOWLEDGE_VALIDATION_SCOPE || '';
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState('');
  const [context, setContext] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [registeredId, setRegisteredId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  async function api<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const baseUrl = validateConnection({
      baseUrl: apiUrl, synthetic, development: process.env.NODE_ENV === 'development', hostname: window.location.hostname,
    });
    const token = synthetic ? 'synthetic-contributor' : await getIdToken();
    if (!token) throw new Error('再ログインしてください。');
    return requestKnowledge<T>({ baseUrl, token, actor: synthetic ? 'contributor' : 'authenticated', path, method, body });
  }

  async function submit() {
    setBusy(true);
    setMessage('');
    setFailed(false);
    try {
      if (!confirmed) throw new Error('共有する最小文脈を確認してください。');
      const grant = synthetic ? undefined : validationGrant(await api<CommonKnowledgeMe>('/me', 'GET'), scope);
      const sharing = sharingFromGrant({ synthetic, grant });
      const body = await buildGapContribution({ intake, summary, context, sharing });
      const result = await api<{ candidateId: string }>('/contributions', 'POST', body);
      setRegisteredId(result.candidateId);
      setMessage(`候補を登録しました（${result.candidateId}）。内容の確認と作業版の作成は受信箱で行います。`);
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : '登録できませんでした。入力内容と権限を確認してください。');
    } finally {
      setBusy(false);
    }
  }

  if (!enabled) {
    return <p className="mt-3 rounded-md bg-white p-3 text-sm text-gray-700">共通知識の受付が無効のため、この画面からは候補を登録できません。</p>;
  }

  return (
    <section className="mt-3 max-w-2xl rounded-md border border-blue-200 bg-white p-3 text-sm text-gray-800">
      {!open && !registeredId && (
        <button type="button" onClick={() => setOpen(true)} className="rounded-md border border-blue-300 px-3 py-1.5 font-semibold text-blue-900 hover:bg-blue-50">
          この未回答をカード候補として登録
        </button>
      )}
      {open && !registeredId && (
        <div className="space-y-2">
          <p className="text-xs text-gray-600">質問文は自動では送りません。要約と文脈は管理者が入力し、個人情報・顧客名は入れないでください。</p>
          <label className="block">
            <span className="font-semibold">要約（200字以内）</span>
            <input value={summary} maxLength={200} onChange={(event) => setSummary(event.currentTarget.value)} className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1" />
          </label>
          <label className="block">
            <span className="font-semibold">文脈（2,000字以内）</span>
            <textarea value={context} maxLength={2000} rows={3} onChange={(event) => setContext(event.currentTarget.value)} className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1" />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.currentTarget.checked)} />
            <span>共有する最小文脈を確認した</span>
          </label>
          <button type="button" disabled={busy} onClick={() => void submit()} className="rounded-md bg-blue-700 px-3 py-1.5 font-semibold text-white disabled:opacity-50">
            候補として登録
          </button>
        </div>
      )}
      {registeredId && (
        <button type="button" onClick={onRegistered} className="rounded-md border border-gray-300 px-3 py-1.5 text-gray-700">閉じる</button>
      )}
      {message && <p role={failed ? 'alert' : 'status'} className={failed ? 'mt-2 text-red-700' : 'mt-2 text-emerald-800'}>{message}</p>}
    </section>
  );
}
