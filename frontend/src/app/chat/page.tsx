'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { getCurrentUser, fetchAuthSession } from 'aws-amplify/auth';
import axios from 'axios';
import { Toast } from '@/components/ui/Toast';
import { ProductWishModal } from '@/components/chat/ProductWishModal';
import { ChatHeader } from '@/components/chat/ChatHeader';
import { ChatSidebar } from '@/components/chat/ChatSidebar';
import { ChatEmptyState } from '@/components/chat/ChatEmptyState';
import { ChatMessageBubble, ChatTypingIndicator } from '@/components/chat/ChatMessageBubble';
import { ChatResearchStatus } from '@/components/chat/ChatResearchStatus';
import { ChatErrorBar } from '@/components/chat/ChatErrorBar';
import { ChatComposer } from '@/components/chat/ChatComposer';
import { buildLoginPath, LOGIN_REASON_EXPIRED } from '@/lib/login-redirect.mjs';
import { chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, isChatQueryTooLong, RESEARCH_SEND_ERROR_MESSAGES } from '@/lib/chat-send-error.mjs';
import { CHAT_PAGE_MESSAGES, chatLoadErrorMessage } from '@/lib/chat-page-messages.mjs';
import { isSignedOutError, PAGE_LOAD_FAILED_MESSAGE } from '@/lib/signed-out-error.mjs';
import {
  documentRequestDraft,
  isAnswerFirstEnabled,
  questionBefore,
} from '@/lib/answer-evidence.mjs';
import { getAnnouncements, Announcement } from '@/lib/announcements';
import { NoticeBanner } from '@/components/announcements/NoticeBanner';
import { resolveInitialChatMode } from '@/lib/chat-session-link.mjs';
import { useOfficialKbGap } from '@/hooks/useOfficialKbGap';
import { modelFromQuestionToSelect } from '@/lib/chat-model-from-question.mjs';
import { effectiveChatFilters, initialResearchJob } from '@/lib/chat-send-helpers.mjs';
import { sortMessagesByTime } from '@/lib/chat-message-order.mjs';
import { useSearchWaitNotice } from '@/hooks/useSearchWaitNotice';
import { completedAnswerTexts, historyToMessages } from '@/lib/chat-history.mjs';
import {
  availableResearchSources,
  normalizeResearchSources,
  toggleResearchSource,
  type ResearchSource,
} from '@/lib/research-sources.mjs';
import { createJobPoller, type JobPoller, type ResearchJobStatus } from '@/lib/research-polling.mjs';
import {
  BadFeedbackReasonId,
  FEEDBACK_COMMENT_MAX,
} from '@/lib/chat-failures';
import type { AnswerMode, ChatMode, Message, ResearchQuota, Session } from '@/types/chat';
import { useStreamingAllowed } from '@/hooks/useStreamingAllowed';
import { RESEARCH_MODE_SETTING, isResearchAllowedNow, useResearchAllowed } from '@/hooks/useResearchAllowed';
import { useRagStream, type SessionLoadResult } from '@/hooks/useRagStream';
import { useProductWish } from '@/hooks/useProductWish';

interface ToastState {
  message: string;
  variant: 'success' | 'error' | 'info';
}

// 回答を先に出し、百分率と弱い候補の旧表記を出さない表示（完成イメージの段階 1b）。既定はオフ
const ANSWER_FIRST = isAnswerFirstEnabled(process.env.NEXT_PUBLIC_ANSWER_FIRST);

export default function ChatPage() {
  const router = useRouter();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [ragMode, setRagMode] = useState<ChatMode>('normal');
  const [answerMode, setAnswerMode] = useState<AnswerMode>('normal');
  const [researchQuota, setResearchQuota] = useState<ResearchQuota | null>(null);
  // じっくり調べるの検索対象（段階 2'-c）。選べる対象は quota 応答の sources.available
  const [researchSources, setResearchSources] = useState<ResearchSource[]>(['document']);
  const researchSourceOptions = availableResearchSources(researchQuota);
  const [researchJob, setResearchJob] = useState<ResearchJobStatus | null>(null);
  const [researchRateLimited, setResearchRateLimited] = useState(false);
  const researchPollerRef = useRef<JobPoller | null>(null);
  const loginRedirectedRef = useRef(false);
  const sessionLoadRef = useRef(0); // fetchSessionMessages の呼び出しの通し番号。最後に呼ばれたものだけを画面に出す（#255）
  const pendingResearchRequestRef = useRef<{
    query: string;
    sessionId: string | null;
    clientRequestId: string;
    userMessageId: string;
  } | null>(null);
  const [currentSession, setCurrentSession] = useState<string | null>(null);
  // 会話を開く・新規チャットのたびに進める番号。送信の応答を待つ間に切り替えたかを、失敗の時に確かめる（古い送信の質問を別の会話の入力欄へ戻さない）
  const viewEpochRef = useRef(0);
  const [openingSession, setOpeningSession] = useState(false); // 会話を開いている間は送らせない（開く先が決まらず、質問が前の会話に届くため。#291 の 2）
  const openSessionRef = useRef(0); // 利用者が最後に開いた読み込みの通し番号。後から開いた会話の読み込みを、先の読み込みの終わりで解かない
  // admin が失敗一覧から他ユーザーのセッションを開いたとき true（閲覧のみ・送信不可）
  const [readOnlySession, setReadOnlySession] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [streamingMessages, setStreamingMessages] = useState<Record<string, string>>({});
  const [streamingMessageId, setStreamingMessageId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [userId, setUserId] = useState<string | null>(null);
  const [isLoadingSessions, setIsLoadingSessions] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [showAllCitations, setShowAllCitations] = useState<Record<string, boolean>>({});
  // 資料カテゴリは複数選択。未選択＝全資料検索。
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  // 機種は UI_MODEL_FILTERS の項目を単一選択（サーバー側で要素完全一致に展開）。
  const [selectedModel, setSelectedModel] = useState('');
  // 質問から読み取って「機種」に入れた値（画面で選び直したら空にする）。チップの文言に使う
  const [modelPickedFromQuestion, setModelPickedFromQuestion] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  // 👎 直後に理由ワンタップを出す対象（必須にしない＝スキップ可）
  const [pendingBadMessageId, setPendingBadMessageId] = useState<string | null>(null);
  const [pendingBadComment, setPendingBadComment] = useState('');
  const [feedbackBusyIds, setFeedbackBusyIds] = useState<Record<string, true>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const { canOpenOfficialKbGap, openOfficialKbGap } = useOfficialKbGap(
    () => router.push('/admin/knowledge/research'),
    () => setToast({ message: '調査候補を開けませんでした。もう一度お試しください。', variant: 'error' }),
  );
  // 要望の送信画面。状態と送信の処理は useProductWish が持つ
  const {
    wishOpen, wishText, wishVariant, wishSubmitting, wishSent, wishError,
    setWishText, handleSubmitWish, openWishModal, closeWishModal,
  } = useProductWish(currentSession, () => setToast({ message: '要望を送信しました。ありがとうございます。', variant: 'success' }));
  const isLawMode = ragMode === 'law';
  // 管理者にだけ出す（調査 API は管理者以外に 403 を返す。使えない人に選択肢を見せない）
  const researchModeAvailable = useResearchAllowed() && !isLawMode;
  const searchWait = useSearchWaitNotice({ loading, isLawMode, isResearch: answerMode === 'research' && researchModeAvailable });
  const researchIsRunning = researchJob?.status === 'queued' || researchJob?.status === 'running';
  // 表示中の告知（障害中・復旧・メンテナンスなど、チャット画面の帯に出すもの）
  const [notices, setNotices] = useState<Announcement[]>([]);
  const [noticesFailed, setNoticesFailed] = useState(false);
  const [sessionsLoadFailed, setSessionsLoadFailed] = useState(false);

  useEffect(() => {
    getAnnouncements(10)
      .then((res) => {
        const seen = new Set<string>();
        const merged = [...(res.activeMaintenance ?? []), ...res.announcements].filter((a) => {
          if (seen.has(a.announcementId)) return false;
          seen.add(a.announcementId);
          return true;
        });
        setNotices(merged);
      })
      .catch(() => { setNotices([]); setNoticesFailed(true); }); // 障害・メンテの案内が出ないことを黙らない
  }, []);

  const API_URL = process.env.NEXT_PUBLIC_RAG_API_URL || '';
  const RESEARCH_API_URL = process.env.NEXT_PUBLIC_RESEARCH_API_URL || API_URL;
  const CHAT_API_URL = process.env.NEXT_PUBLIC_CHAT_API_URL || '';

  const handleAuthenticationError = (err: unknown): boolean => {
    const status = axios.isAxiosError(err)
      ? err.response?.status
      : err instanceof Error && 'status' in err ? err.status : undefined;
    if (status !== 401) return false;
    researchPollerRef.current?.stopAll();
    setLoading(false);
    setIsLoadingSessions(false);
    setError('ログインの有効期限が切れました。もう一度ログインしてください。');
    if (!loginRedirectedRef.current) {
      loginRedirectedRef.current = true;
      router.replace(buildLoginPath('/chat', LOGIN_REASON_EXPIRED));
    }
    return true;
  };

  const getAuthToken = async (): Promise<string> => {
    try {
      const session = await fetchAuthSession();
      const token = session.tokens?.idToken?.toString();
      if (!token) throw Object.assign(new Error('Authentication required'), { status: 401 });
      return token;
    } catch (err) {
      if (err instanceof Error && ['NotAuthorizedException', 'UserUnAuthenticatedException'].includes(err.name)) {
        throw Object.assign(new Error('Authentication required'), { status: 401 });
      }
      throw err;
    }
  };

  useEffect(() => {
    const refreshQuota = async () => {
      try {
        const token = await getAuthToken();
        const response = await axios.get<ResearchQuota>(`${RESEARCH_API_URL}/rag/research/quota`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        setResearchQuota(response.data);
      } catch (err) {
        if (handleAuthenticationError(err)) return;
        setResearchQuota(null);
      }
    };
    if (userId && researchModeAvailable) void refreshQuota();
  }, [userId, researchModeAvailable]);

  useEffect(() => {
    const poller = createJobPoller({
      fetchJob: async (jobId) => {
        try {
          const token = await getAuthToken();
          const response = await axios.get<ResearchJobStatus>(
            `${RESEARCH_API_URL}/rag/research/${encodeURIComponent(jobId)}`,
            { headers: { Authorization: `Bearer ${token}` } },
          );
          return response.data;
        } catch (error: unknown) {
          if (handleAuthenticationError(error)) {
            throw Object.assign(new Error('Authentication required'), { status: 401 });
          }
          const status = axios.isAxiosError(error) ? error.response?.status : undefined;
          throw Object.assign(new Error('Research status request failed'), { status });
        }
      },
      onUpdate: (_jobId, result) => {
        setResearchJob(result);
        setResearchRateLimited(false);
        if (result.status === 'completed' && result.message) {
          const saved = result.message;
          const messageId = String(saved.messageId || `research-${result.jobId}`);
          const assistantMessage: Message = {
            id: messageId,
            role: 'assistant',
            content: String(saved.content || ''),
            timestamp: String(saved.timestamp || new Date().toISOString()),
            citations: saved.citations as string[] | undefined,
            // じっくりの途中の聞き返し（F4）は、通常の聞き返しと同じ表示にする
            responseType: saved.responseType === 'clarify' ? 'clarify' : 'research',
            clarifyQuestions: Array.isArray(saved.clarifyQuestions) ? saved.clarifyQuestions as string[] : undefined,
            sourceDocuments: saved.sourceDocuments as Message['sourceDocuments'],
          };
          setCurrentSession(result.sessionId || null);
          setMessages((previous) => previous.some((item) => item.id === messageId)
            ? previous
            : [...previous, assistantMessage]);
          setStreamingMessages((previous) => ({ ...previous, [messageId]: assistantMessage.content }));
          setStreamingMessageId(null);
          setLoading(false);
        }
        if (result.status === 'completed' || result.status === 'failed') {
          setLoading(false);
          void (async () => {
            try {
              const token = await getAuthToken();
              const response = await axios.get<ResearchQuota>(`${RESEARCH_API_URL}/rag/research/quota`, {
                headers: { Authorization: `Bearer ${token}` },
              });
              setResearchQuota(response.data);
            } catch (err) {
              if (handleAuthenticationError(err)) return;
              setResearchQuota(null);
            }
          })();
        }
      },
      onGiveUp: (jobId) => {
        setResearchJob((current) => current?.jobId === jobId
          ? { ...current, status: 'unavailable' }
          : current);
        setLoading(false);
      },
      onRateLimited: () => setResearchRateLimited(true),
    });
    researchPollerRef.current = poller;
    const onVisibilityChange = () => poller.setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      poller.stopAll();
      researchPollerRef.current = null;
    };
  }, []);

  const resumeResearchJob = async (sessionId: string) => {
    if (!(await isResearchAllowedNow())) return;
    try {
      const token = await getAuthToken();
      if (!token) return;
      const response = await axios.get<{ job: ResearchJobStatus | null }>(`${RESEARCH_API_URL}/rag/research`, {
        params: { sessionId },
        headers: { Authorization: `Bearer ${token}` },
      });
      const job = response.data.job;
      if (job?.jobId && (job.status === 'queued' || job.status === 'running')) {
        setResearchJob(job);
        setAnswerMode('research');
        researchPollerRef.current?.start(job.jobId, {
          visible: document.visibilityState === 'visible',
          pollAfterMs: job.pollAfterMs,
        });
      }
    } catch (err) {
      if (handleAuthenticationError(err)) return;
      // Old sessions and API deployments without the feature have nothing to resume.
    }
  };

  // 初期化：ユーザー情報取得とセッション読み込み
  useEffect(() => {
    const initializeChat = async () => {
      const initialMode: ChatMode = resolveInitialChatMode(window.location.search);
      setRagMode(initialMode);

      // 開発モード: 認証をスキップする場合
      const skipAuth = process.env.NEXT_PUBLIC_SKIP_AUTH === 'true';
      const canBypassAuth = skipAuth && process.env.NODE_ENV !== 'production';

      if (skipAuth && !canBypassAuth) {
        console.warn('[ChatPage] NEXT_PUBLIC_SKIP_AUTH is enabled, but bypass is disabled in production.');
      }

      if (canBypassAuth) {
        // モックユーザーIDを設定
        const mockUserId = 'dev-user-123';
        setUserId(mockUserId);
        // セッション取得はスキップ（APIが利用できないため）
        setIsLoadingSessions(false);
        setSessions([]);
        return;
      }

      try {
        const user = await getCurrentUser();
        const subId = user.userId;
        setUserId(subId);

        // セッション一覧を取得
        await fetchSessions(initialMode);
      } catch (err) {
        console.error('Initialize error:', err);
        // ログインが無い・切れた時だけログイン画面へ（ログイン画面はサインアウトする）。通信の失敗などはその場で案内する
        if (isSignedOutError(err)) router.push(buildLoginPath(null));
        else { setIsLoadingSessions(false); setSessionsLoadFailed(true); setError(PAGE_LOAD_FAILED_MESSAGE); }
      }
    };

    initializeChat();
  }, [router]);

  // ホームのクイック質問 (?q=...) と失敗一覧からのセッション (?session=...)
  useEffect(() => {
    if (!userId) return;
    const params = new URLSearchParams(window.location.search);
    const initialMode: ChatMode = resolveInitialChatMode(window.location.search);
    setRagMode(initialMode);
    const q = params.get('q');
    const sessionId = params.get('session');
    let dirty = false;
    if (q) {
      setInput(q);
      dirty = true;
      setTimeout(() => textareaRef.current?.focus(), 100);
    }
    // 先輩チャットの「じっくり調べるで確かめる」(?research=1&q=...)。選んだ状態で開くだけで、送信は利用者が行う。
    if (params.get('research') === '1' && initialMode !== 'law' && RESEARCH_MODE_SETTING !== 'off') {
      void isResearchAllowedNow().then((allowed) => { if (allowed) setAnswerMode('research'); });
      dirty = true;
    }
    if (sessionId) {
      dirty = true;
      // setRagMode は次の描画まで反映されないため、取得モードは明示的に渡す（既定の ragMode は古い）
      fetchSessionMessages(sessionId, initialMode).catch((err) => {
        console.error('Failed to open session from URL:', err);
        setError(CHAT_PAGE_MESSAGES.openFailed);
      });
    }
    if (dirty) {
      // URL からクエリを除去してリロード時の再適用を防ぐ
      window.history.replaceState(
        {},
        '',
        initialMode === 'law' ? `${window.location.pathname}?mode=law` : window.location.pathname,
      );
    }
  }, [userId]);

  // タイプライター効果の実装
  useEffect(() => {
    if (!streamingMessageId) return;

    const message = messages.find(m => m.id === streamingMessageId);
    if (!message || message.role !== 'assistant') return;

    const fullText = message.content;
    const currentText = streamingMessages[streamingMessageId] || '';

    if (currentText.length >= fullText.length) {
      // タイプライター効果完了
      setStreamingMessageId(null);
      return;
    }

    // 文字を追加（日本語の場合は2文字ずつ、英語の場合は5文字ずつ）
    const isJapanese = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(fullText[currentText.length] || '');
    const chunkSize = isJapanese ? 2 : 5;
    const nextText = fullText.slice(0, currentText.length + chunkSize);

    const timer = setTimeout(() => {
      setStreamingMessages(prev => ({
        ...prev,
        [streamingMessageId]: nextText
      }));
    }, isJapanese ? 30 : 20); // 日本語は少し遅めに

    return () => clearTimeout(timer);
  }, [streamingMessages, streamingMessageId, messages]);

  // 通常モードの回答を、届いた順に出すか（フラグと、対象が管理者だけのときは利用者のグループで決まる。既定はオフ）
  const streamingAllowed = useStreamingAllowed();
  // 回答を届いた順に出す処理（止める・途切れた時の読み直しを含む）は useRagStream が持つ
  // recovering: 保存された回答を履歴から読み直している間。その間は同じ会話で次の質問を送らせない（#255）
  const {
    streamActive, recovering, runStream, stopStream, detachStream, recoverTimedOut, issueRequestId,
  } = useRagStream({
    apiUrl: API_URL, chatApiUrl: CHAT_API_URL, ragMode, messages, setMessages, currentSession, setCurrentSession,
    setError, setLoading, getAuthToken, handleAuthenticationError, onAnswered: searchWait.recordAnswer,
    fetchSessions: (mode) => fetchSessions(mode), fetchSessionMessages: (id, mode, stillWanted) => fetchSessionMessages(id, mode, stillWanted),
    onModelFromQuestion: (value) => {
      const model = modelFromQuestionToSelect(value as string | null | undefined, selectedModel, isLawMode);
      if (model) {
        setSelectedModel(model);
        setModelPickedFromQuestion(model);
      }
    },
  });
  const shownViewRef = useRef({ session: currentSession, idle: true }); // 開いている会話と、待つものが無いか（切り替えた後の回答に使う。#303 A）
  useEffect(() => { shownViewRef.current = { session: currentSession, idle: !(loading || recovering || openingSession || streamActive || researchIsRunning) }; });

  // メッセージ自動スクロール（最適化）
  useEffect(() => {
    if (messagesEndRef.current && messagesContainerRef.current) {
      const timer = setTimeout(() => {
        const container = messagesContainerRef.current;
        if (container) {
          const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 200;
          // 文字が順に届いている間は、下端にいるときだけ追う（上へ動かしたら追わない）
          if (isNearBottom || (loading && !streamActive)) {
            messagesEndRef.current?.scrollIntoView({ behavior: streamActive ? 'auto' : 'smooth', block: 'end' });
            setShowScrollButton(false);
          }
        }
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [messages, loading, streamingMessages, streamActive]);

  // スクロール位置を監視してスクロールボタンの表示を制御
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 200;
      setShowScrollButton(!isNearBottom && messages.length > 0);
    };

    container.addEventListener('scroll', handleScroll);
    handleScroll(); // 初期状態をチェック

    return () => container.removeEventListener('scroll', handleScroll);
  }, [messages.length]);

  // 最新の会話にスクロール
  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    setShowScrollButton(false);
  };

  const fetchSessions = async (mode: ChatMode = ragMode) => {
    try {
      setIsLoadingSessions(true);
      const token = await getAuthToken();
      
      // userId はサーバー側で ID トークンのクレームから決まるため送らない
      const response = await axios.get(`${CHAT_API_URL}/chat/sessions`, {
        params: { mode },
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      setSessions(response.data.sessions || []);
      setSessionsLoadFailed(false);
    } catch (err: any) {
      if (handleAuthenticationError(err)) return;
      // err.config は headers.Authorization（ID トークン）を含むためログに出さない
      console.error('Error fetching sessions:', {
        message: err.message,
        status: err.response?.status,
        statusText: err.response?.statusText,
        data: err.response?.data
      });
      setSessionsLoadFailed(true);
      setError(chatLoadErrorMessage('list', err));
    } finally {
      setIsLoadingSessions(false);
    }
  };

  const fetchSessionMessages = async (sessionId: string, mode: ChatMode = ragMode, stillWanted?: () => boolean): Promise<SessionLoadResult> => {
    const call = (sessionLoadRef.current += 1);
    if (!stillWanted) { viewEpochRef.current += 1; setLoading(false); openSessionRef.current = call; setOpeningSession(true); } // 読み直しからは開いたのではない。待っていた回答は前の会話のもの（表示を残さない）
    try {
      detachStream();
      researchPollerRef.current?.stopAll();
      pendingResearchRequestRef.current = null;
      setResearchJob(null);
      setResearchRateLimited(false);
      const token = await getAuthToken();
      const response = await axios.get(`${CHAT_API_URL}/chat/sessions/${sessionId}/messages`, {
        params: { mode },
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      if (call !== sessionLoadRef.current || stillWanted?.() === false) return 'failed'; // 追い越された・読み直しが終わった後に返った。画面は書き換えない
      // 履歴の行を時刻順に並べ、ID の無い行に画面用の ID を付ける（F21）
      const normalizedMessages = historyToMessages(response.data.messages, sessionId);
      setMessages(normalizedMessages);
      // 既存のメッセージはタイプライター効果なしで表示
      setStreamingMessages(completedAnswerTexts(normalizedMessages));
      setStreamingMessageId(null);

      setCurrentSession(sessionId);
      setReadOnlySession(Boolean(response.data.readOnly));
      if (!response.data.readOnly && mode === 'normal') void resumeResearchJob(sessionId);
      return 'ok';
    } catch (err) {
      if (call !== sessionLoadRef.current || stillWanted?.() === false) return 'failed';
      if (handleAuthenticationError(err)) return 'auth';
      console.error('Error fetching messages');
      if (!stillWanted) setError(chatLoadErrorMessage('open', err)); // 読み直しの途中の失敗は、回数を使い切った時の案内に任せる
      return 'failed';
    } finally { if (!stillWanted && openSessionRef.current === call) setOpeningSession(false); }
  };

  const handleSendMessage = async () => {
    // 開いた時の確認に失敗した後（利用者が分からないまま）は送れない。黙って何もしないのではなく、再読み込みを案内する
    if (!userId && !isLoadingSessions && input.trim()) { setError(PAGE_LOAD_FAILED_MESSAGE); return; }
    if (!input.trim() || loading || recovering || openingSession || researchIsRunning || !userId || readOnlySession) return;

    const trimmedQuery = input.trim();
    const viewEpoch = viewEpochRef.current;
    // 字数の上限を超えた質問は送らずに案内する（入力欄の質問は消さない）。じっくり調べるの受付は上限が別
    if (!(answerMode === 'research' && researchModeAvailable) && isChatQueryTooLong(input)) { setError(CHAT_SEND_ERROR_MESSAGES.tooLong); return; }
    if (answerMode === 'research' && researchModeAvailable) {
      const pending = pendingResearchRequestRef.current;
      if (!pending || pending.query !== trimmedQuery || pending.sessionId !== currentSession) {
        pendingResearchRequestRef.current = {
          query: trimmedQuery,
          sessionId: currentSession,
          clientRequestId: crypto.randomUUID(),
          userMessageId: `research-user-${crypto.randomUUID()}`,
        };
      }
    }
    const pendingResearchRequest = pendingResearchRequestRef.current;

    const userMessage: Message = {
      id: answerMode === 'research' && researchModeAvailable
        ? pendingResearchRequest?.userMessageId || `msg_${Date.now()}`
        : `msg_${Date.now()}`,
      role: 'user',
      content: input,
      timestamp: new Date().toISOString()
    };

    // ローカル UI 更新
    setMessages((previous) => previous.some((message) => message.id === userMessage.id)
      ? previous
      : [...previous, userMessage]);
    setInput('');
    // textareaの高さをリセット
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = '42px';
    }
    setLoading(true);
    setError('');
    // 送信ごとの ID。回答の行に保存され、読み直しは同じ ID の回答だけを探す。送信の時点の画面と対で覚える（#255）
    const ragClientRequestId = issueRequestId();

    try {
      const token = await getAuthToken();
      const effectiveFilters = effectiveChatFilters(isLawMode, selectedCategories, selectedModel);

      if (answerMode === 'research' && researchModeAvailable) {
        const response = await axios.post(`${RESEARCH_API_URL}/rag/research`, {
          sessionId: currentSession,
          query: input,
          clientRequestId: pendingResearchRequest?.clientRequestId,
          filters: effectiveFilters,
          sources: normalizeResearchSources(researchSources, availableResearchSources(researchQuota)),
        }, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
        const data = response.data;
        if (viewEpochRef.current !== viewEpoch) { // 切り替えた後の受付は元の会話のもの。画面には出さず一覧だけ更新する
          // 送り直し用の ID は、この受付のものだけ消す（切り替え先で次に送った質問の ID は残す。#303 E）
          if (pendingResearchRequestRef.current?.clientRequestId === pendingResearchRequest?.clientRequestId) pendingResearchRequestRef.current = null;
          if (data.quota) setResearchQuota(data.quota);
          void fetchSessions('normal');
          return;
        }
        // じっくりでも、質問から読み取った機種を未選択のときだけ「機種」に入れる（2026-11-13 itai 決定）
        const researchModel = modelFromQuestionToSelect(data.modelFromQuestion, selectedModel, isLawMode);
        if (researchModel) {
          setSelectedModel(researchModel);
          setModelPickedFromQuestion(researchModel);
        }
        if (data.userMessageId) {
          setMessages((previous) => previous.map((message) => message.id === userMessage.id
            ? { ...message, id: data.userMessageId }
            : message));
        }
        pendingResearchRequestRef.current = null;
        if (data.sessionId) setCurrentSession(data.sessionId);
        if (data.quota) setResearchQuota(data.quota);
        if (data.responseType === 'clarify') {
          const clarifyMessage: Message = {
            id: data.aiMessageId || `clarify-${Date.now()}`,
            role: 'assistant',
            content: data.content,
            timestamp: new Date().toISOString(),
            responseType: 'clarify',
            clarifyQuestions: data.clarifyQuestions,
          };
          setMessages((previous) => [...previous, clarifyMessage]);
          setStreamingMessageId(null);
          if (!currentSession && data.sessionId) await fetchSessions('normal');
          return;
        }
        const job = initialResearchJob(data);
        setResearchJob(job);
        setResearchRateLimited(false);
        researchPollerRef.current?.start(job.jobId, {
          visible: document.visibilityState === 'visible',
          pollAfterMs: data.pollAfterMs,
        });
        if (!currentSession && data.sessionId) await fetchSessions('normal');
        return;
      }

      const payload = {
        sessionId: currentSession,
        userId: userId,
        query: input,
        mode: ragMode,
        filters: effectiveFilters,
        clientRequestId: ragClientRequestId,
      };
      // 届いた順に出す。処理されていないと応答で分かったとき（経路が無い・対象の外）だけ、下の同期でやり直す
      if (streamingAllowed && ragMode === 'normal') {
        const streamed = await runStream(payload, token, userMessage.id);
        // 受け付けられずに終わった時は、同期の失敗と同じく質問を入力欄に戻す
        if (streamed === 'rejected' && viewEpochRef.current === viewEpoch) setInput((current) => current || input);
        if (streamed !== 'fallback') return;
      }

      const response = await axios.post(`${API_URL}/rag/query`, payload, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });

      // 切り替えた後の回答は元の会話のもの（保存は済み）。切り替え先の画面には出さず、一覧だけ更新する。
      // 元の会話に戻って、ほかに待つものが無い時だけ、保存済みの回答を読み込み直して出す（#303 A）
      if (viewEpochRef.current !== viewEpoch) {
        searchWait.recordAnswer(response.data.responseType);
        void fetchSessions(ragMode);
        const answeredSession = response.data.sessionId || currentSession;
        const backInAnsweredSession = () => shownViewRef.current.session === answeredSession && shownViewRef.current.idle;
        if (answeredSession && backInAnsweredSession()) void fetchSessionMessages(answeredSession, ragMode, backInAnsweredSession);
        return;
      }

      const aiId = response.data.aiMessageId || response.data.messageId || `msg-ai-${Date.now()}`;
      const aiMessage: Message = {
        id: aiId,
        role: 'assistant',
        content: response.data.content,
        timestamp: response.data.timestamp,
        citations: response.data.citations,
        responseType: response.data.responseType,
        clarifyQuestions: response.data.clarifyQuestions,
        pageCandidates: response.data.pageCandidates,
        sourceDocuments: response.data.sourceDocuments
      };

      setMessages(prev => [...prev, aiMessage]);
      searchWait.recordAnswer(response.data.responseType); // 次の質問で、待ちの案内を出すかを決めるのに使う

      // 質問の文言から読み取った機種（2026-11-13 itai 決定）を、未選択のときだけ「機種」に入れる。
      // 2 問目以降の「それが〜」のように機種名のない質問でも絞り込みが続く。利用者は画面で外せる。
      const modelFromQuestion = modelFromQuestionToSelect(
        response.data.modelFromQuestion, selectedModel, isLawMode,
      );
      if (modelFromQuestion) {
        setSelectedModel(modelFromQuestion);
        setModelPickedFromQuestion(modelFromQuestion);
      }

      // clarify / not_found は定型文なのでタイプライター不要（意図: 候補・聞き返しをすぐ読ませる）
      if (response.data.responseType === 'clarify' || response.data.responseType === 'not_found') {
        setStreamingMessageId(null);
      } else {
        setStreamingMessageId(aiId);
        setStreamingMessages(prev => ({
          ...prev,
          [aiId]: ''
        }));
      }

      // 新規セッションの場合はセッション一覧を更新
      if (!currentSession && response.data.sessionId) {
        setCurrentSession(response.data.sessionId);
        await fetchSessions(ragMode);
        // 一覧を待つ間に「新しいチャット」や別の会話へ移っていたら、この会話を開き直さない（#303 C）
        if (viewEpochRef.current === viewEpoch) await fetchSessionMessages(response.data.sessionId, ragMode);
      }
    } catch (err: any) {
      if (handleAuthenticationError(err)) return;
      // err.config は headers.Authorization（ID トークン）を含むためログに出さない
      console.error('Error sending RAG query:', {
        message: err.message,
        status: err.response?.status,
        statusText: err.response?.statusText,
        data: err.response?.data,
        url: err.config?.url
      });
      if (viewEpochRef.current !== viewEpoch) { void fetchSessions(answerMode === 'research' ? 'normal' : ragMode); return; } // 切り替えた後の失敗は元の会話のもの。エラーは出さず一覧だけ更新する（29 秒で切れても回答は保存され得る。#303 B）
      const researchError = err.response?.data?.error;
      let recoveringAnswer = false;
      if (answerMode === 'research' && researchError === 'DailyLimitExceeded') {
        if (err.response?.data?.quota) setResearchQuota(err.response.data.quota);
        setError(RESEARCH_SEND_ERROR_MESSAGES.DailyLimitExceeded);
      } else if (answerMode === 'research' && researchError === 'ResearchAlreadyRunning') {
        setError(RESEARCH_SEND_ERROR_MESSAGES.ResearchAlreadyRunning);
        if (currentSession) void resumeResearchJob(currentSession);
      } else if (answerMode === 'research' && researchError === 'ResearchUnavailable') {
        setError(RESEARCH_SEND_ERROR_MESSAGES.ResearchUnavailable);
      } else if (answerMode !== 'research' && recoverTimedOut(err.response?.status, ragClientRequestId)) {
        recoveringAnswer = true; // 29 秒の上限で切れた時は、エラーにせず保存された回答を読み直す
      } else {
        setError(chatSendErrorMessage(err, { query: input })); // サーバー・Gateway の英語の文は出さない
      }
      // ユーザーメッセージは残す。打った質問も入力欄に戻す（その間に打ち始めた文があれば上書きしない）。
      // 待つ間に別の会話へ切り替えていたら戻さない（別の会話の質問として送られてしまうため）。
      // 保存された回答を読み直している時も戻さない（質問は届いている。送り直すと回答と履歴が二重になる）
      if (!recoveringAnswer && viewEpochRef.current === viewEpoch) setInput((current) => current || input);
    } finally {
      if (viewEpochRef.current === viewEpoch) setLoading(false); // 切り替えた後は、切り替え先の読み込み表示に触らない
    }
  };

  const handleNewSession = () => {
    detachStream();
    viewEpochRef.current += 1;
    setLoading(false); // 待っていた回答は前の会話のもの（表示を残さない）
    sessionLoadRef.current += 1; setOpeningSession(false); // 開いている途中の会話は開かない。送信も止めたままにしない（#303 D）
    researchPollerRef.current?.stopAll();
    setResearchJob(null);
    setResearchRateLimited(false);
    setCurrentSession(null);
    setReadOnlySession(false);
    setMessages([]);
    setStreamingMessages({});
    setStreamingMessageId(null);
    setInput('');
    setError('');
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (!window.confirm(CHAT_PAGE_MESSAGES.deleteConfirm)) return;

    try {
      const token = await getAuthToken();
      await axios.delete(`${CHAT_API_URL}/chat/sessions/${sessionId}`, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      setSessions(sessions.filter(s => s.sessionId !== sessionId));
      if (currentSession === sessionId) {
        handleNewSession();
      }
    } catch (err) {
      // 削除の 401 はログイン画面へ送らず、その場で案内する（削除と評価の送信は、認証切れの移動の対象外。docs/api/common.md）
      setError(chatLoadErrorMessage('delete', err));
    }
  };

  const handleCopyMessage = async (messageId: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMessageId(messageId);
      setTimeout(() => setCopiedMessageId(null), 2000);
    } catch (err) {
      console.error('Copy failed:', err);
      setToast({ message: CHAT_PAGE_MESSAGES.copyFailed, variant: 'error' });
    }
  };

  const handleSuggestedQuestion = (q: string) => {
    setInput(q);
    setTimeout(() => textareaRef.current?.focus(), 50);
  };

  const handleFeedback = async (
    messageId: string,
    feedback: 'good' | 'bad',
    reason?: BadFeedbackReasonId,
    comment?: string,
  ) => {
    if (!currentSession || feedbackBusyIds[messageId]) return;

    const previous = messages.find((m) => m.id === messageId);
    const trimmedComment = comment?.trim().slice(0, FEEDBACK_COMMENT_MAX);

    setFeedbackBusyIds((prev) => ({ ...prev, [messageId]: true }));
    setMessages((prev) => prev.map((m) =>
      m.id === messageId
        ? {
            ...m,
            feedback,
            feedbackReason: feedback === 'bad' ? (reason || m.feedbackReason || null) : null,
            feedbackComment:
              feedback === 'good'
                ? null
                : trimmedComment
                  ? trimmedComment
                  : m.feedbackComment,
          }
        : m
    ));

    if (feedback === 'good') {
      setPendingBadMessageId(null);
      setPendingBadComment('');
    } else if (!reason && !trimmedComment) {
      setPendingBadMessageId(messageId);
      setPendingBadComment('');
    } else if (trimmedComment) {
      setPendingBadMessageId(null);
      setPendingBadComment('');
    }

    try {
      const token = await getAuthToken();
      const body: Record<string, string> = {
        sessionId: currentSession,
        feedback,
      };
      if (feedback === 'bad' && reason) {
        body.reason = reason;
      }
      if (feedback === 'bad' && trimmedComment) {
        body.comment = trimmedComment;
      }
      await axios.put(`${CHAT_API_URL}/chat/messages/${messageId}/feedback`, body, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });

      // 👎 初回タップはパネル誘導だけでトーストしない（うるささ防止）
      if (feedback === 'good') {
        setToast({ message: 'ありがとうございます。評価を記録しました。', variant: 'success' });
      } else if (trimmedComment) {
        setToast({ message: '補足を記録しました。', variant: 'success' });
      } else if (reason) {
        setToast({ message: '理由を記録しました。補足があれば続けて書けます。', variant: 'info' });
      }
    } catch (err) {
      console.error('Error submitting feedback:', err);
      if (previous) {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? previous : m)));
      }
      if (feedback === 'bad' && !reason && !trimmedComment) {
        setPendingBadMessageId(null);
      }
      setToast({ message: '評価の送信に失敗しました。もう一度お試しください。', variant: 'error' });
    } finally {
      setFeedbackBusyIds((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    }
  };

  const handleBadReason = async (messageId: string, reason: BadFeedbackReasonId) => {
    await handleFeedback(messageId, 'bad', reason, pendingBadComment);
  };

  const handleBadCommentOnly = async (messageId: string) => {
    if (!pendingBadComment.trim()) return;
    await handleFeedback(messageId, 'bad', undefined, pendingBadComment);
  };

  const openBadReasonPanel = (messageId: string, existingComment?: string | null) => {
    setPendingBadMessageId(messageId);
    setPendingBadComment(existingComment || '');
  };

  return (
    <div className={ANSWER_FIRST ? 'h-screen bg-ds-ground flex flex-col overflow-hidden' : 'h-screen bg-gradient-to-br from-gray-50 to-gray-100 flex flex-col overflow-hidden'}>
      {/* 障害中・メンテナンスなどの帯（critical は閉じられない） */}
      <NoticeBanner announcements={notices} loadFailed={noticesFailed} />
      <ChatHeader
        answerFirst={ANSWER_FIRST}
        isLawMode={isLawMode}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        onOpenWish={() => openWishModal()}
      />

      <ProductWishModal
        answerFirst={ANSWER_FIRST}
        open={wishOpen}
        text={wishText}
        submitting={wishSubmitting}
        sent={wishSent}
        error={wishError}
        variant={wishVariant}
        onTextChange={setWishText}
        onSubmit={handleSubmitWish}
        onClose={closeWishModal}
      />

      {toast && (
        <Toast
          message={toast.message}
          variant={toast.variant}
          onDismiss={() => setToast(null)}
        />
      )}

      <div className="flex flex-1 overflow-hidden relative h-full">
        <ChatSidebar
          answerFirst={ANSWER_FIRST}
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          isLoadingSessions={isLoadingSessions}
          loadFailed={sessionsLoadFailed}
          sessions={sessions}
          currentSession={currentSession}
          onNewSession={handleNewSession}
          onOpenSession={(sessionId) => fetchSessionMessages(sessionId)}
          onDeleteSession={handleDeleteSession}
        />

        {/* Main Chat Area */}
        <div className={ANSWER_FIRST ? 'flex-1 flex flex-col bg-ds-ground relative min-h-0 overflow-hidden' : 'flex-1 flex flex-col bg-white relative min-h-0 overflow-hidden'}>
          {/* Messages Area */}
          <div
            ref={messagesContainerRef}
            className="flex-1 overflow-y-auto p-2.5 sm:p-4 lg:p-5 min-h-0 max-h-full scroll-smooth"
            style={{ maxHeight: 'calc(100vh - 150px)' }}
          >
            {messages.length === 0 ? (
              <ChatEmptyState
                answerFirst={ANSWER_FIRST}
                isLawMode={isLawMode}
                onSuggestedQuestion={handleSuggestedQuestion}
              />
            ) : (
              <div className="space-y-2.5 max-w-4xl mx-auto w-full px-2 sm:px-3">
              <>
                {messages.map((message, index) => (
                  <ChatMessageBubble
                    key={message.clientKey || message.id}
                    message={message}
                    index={index}
                    answerFirst={ANSWER_FIRST}
                    isLawMode={isLawMode}
                    researchModeSetting={RESEARCH_MODE_SETTING}
                    currentSession={currentSession}
                    streamingMessageId={streamingMessageId}
                    streamingMessages={streamingMessages}
                    selectedCategories={selectedCategories}
                    selectedModel={selectedModel}
                    showNotFoundActions={index === messages.length - 1 && !readOnlySession}
                    citationsOpen={Boolean(showAllCitations[message.id])}
                    onToggleCitations={() => setShowAllCitations(prev => ({ ...prev, [message.id]: !prev[message.id] }))}
                    onClarifyQuestion={(q) => {
                      setInput((prev) => (prev.trim() ? `${prev.trim()}\n${q}` : q));
                      setTimeout(() => textareaRef.current?.focus(), 50);
                    }}
                    onClearCategoryFilter={() => {
                      setSelectedCategories([]);
                      setFiltersOpen(true);
                    }}
                    onRetryWithoutFilters={() => {
                      setSelectedCategories([]);
                      setSelectedModel('');
                      setInput(questionBefore(messages, index));
                      setTimeout(() => textareaRef.current?.focus(), 50);
                    }}
                    onRequestDocument={() => {
                      // 書きかけの要望があれば上書きしない
                      if (!wishText.trim()) setWishText(documentRequestDraft(questionBefore(messages, index)));
                      openWishModal('document_request');
                    }}
                    onOpenKbGap={
                      canOpenOfficialKbGap && !isLawMode && !loading && !error
                        ? () => void openOfficialKbGap(message.id)
                        : undefined
                    }
                    copied={copiedMessageId === message.id}
                    feedbackPanelOpen={pendingBadMessageId === message.id}
                    pendingComment={pendingBadComment}
                    feedbackBusy={Boolean(feedbackBusyIds[message.id])}
                    onCopy={() => handleCopyMessage(message.id, message.content)}
                    onGood={() => handleFeedback(message.id, 'good')}
                    onBad={() => handleFeedback(message.id, 'bad')}
                    onReason={(reason) => handleBadReason(message.id, reason)}
                    onCommentChange={setPendingBadComment}
                    onCommentSubmit={() => handleBadCommentOnly(message.id)}
                    onOpenPanel={() => openBadReasonPanel(message.id, message.feedbackComment)}
                    onClosePanel={() => {
                      setPendingBadMessageId(null);
                      setPendingBadComment('');
                    }}
                  />
                ))}
                <ChatResearchStatus
                  answerFirst={ANSWER_FIRST}
                  researchModeSetting={RESEARCH_MODE_SETTING}
                  researchJob={researchJob}
                  researchRateLimited={researchRateLimited}
                  researchIsRunning={researchIsRunning}
                  researchModeAvailable={researchModeAvailable}
                  answerMode={answerMode}
                  researchQuota={researchQuota}
                  onFallbackToNormal={() => {
                    const lastQuestion = [...messages].reverse().find((item) => item.role === 'user')?.content;
                    setAnswerMode('normal');
                    if (lastQuestion) setInput(lastQuestion);
                    setResearchJob(null);
                  }}
                />
                {/* Typing Indicator */}
                {loading && !streamActive && <ChatTypingIndicator answerFirst={ANSWER_FIRST} notice={searchWait.text} />}
                <div ref={messagesEndRef} />
              </>
              </div>
            )}
          </div>

          {/* Scroll to Bottom Button - ChatGPT style */}
          {showScrollButton && messages.length > 0 && (
            <div className="absolute bottom-20 right-4 sm:right-6 z-20">
              <button
                onClick={scrollToBottom}
                className={ANSWER_FIRST ? 'p-2.5 bg-white border border-ds-line rounded-full shadow-lg transition-all duration-200 hover:bg-ds-ground group animate-fade-in' : 'p-2.5 bg-white border border-gray-300 rounded-full shadow-lg hover:shadow-xl transition-all duration-200 hover:bg-gray-50 group animate-fade-in'}
                aria-label="最新の会話にスクロール"
              >
                <svg className={ANSWER_FIRST ? 'w-5 h-5 text-ds-text group-hover:text-ds-primary transition-colors' : 'w-5 h-5 text-gray-700 group-hover:text-blue-600 transition-colors'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
                </svg>
              </button>
            </div>
          )}

          {/* Error Message */}
          {error && <ChatErrorBar answerFirst={ANSWER_FIRST} message={error} onDismiss={() => setError('')} />}

          {/* Input Area - Fixed at bottom */}
          <ChatComposer
            answerFirst={ANSWER_FIRST}
            isLawMode={isLawMode}
            researchModeSetting={RESEARCH_MODE_SETTING}
            researchModeAvailable={researchModeAvailable}
            answerMode={answerMode}
            onAnswerModeChange={setAnswerMode}
            researchQuota={researchQuota}
            researchSourceOptions={researchSourceOptions}
            selectedResearchSources={normalizeResearchSources(researchSources, researchSourceOptions)}
            onToggleResearchSource={(source) => setResearchSources((current) => toggleResearchSource(
              normalizeResearchSources(current, researchSourceOptions), source, researchSourceOptions,
            ))}
            filterBar={{
              filtersOpen, setFiltersOpen,
              selectedCategories, setSelectedCategories,
              selectedModel, setSelectedModel,
              modelPickedFromQuestion, setModelPickedFromQuestion,
            }}
            readOnlySession={readOnlySession}
            loading={loading || recovering || openingSession}
            researchIsRunning={researchIsRunning}
            textareaRef={textareaRef}
            input={input}
            onInputChange={setInput}
            onSend={handleSendMessage}
            canStop={streamActive}
            onStop={stopStream}
          />
        </div>
      </div>
    </div>
  );
}
