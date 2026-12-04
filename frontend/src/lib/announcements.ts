import { readIdToken } from './auth-helpers';
import { requestApiJson } from './api-error-message.mjs';
import { describeAnnouncementSaveFailure } from './announcement-save-error.mjs';

const API_URL = process.env.NEXT_PUBLIC_APP_API_URL || '';

export type AnnouncementType = 'update' | 'maintenance' | 'notice';
export type Severity = 'info' | 'warning' | 'critical';
export type AnnouncementStatus = 'draft' | 'scheduled' | 'published';

export interface Announcement {
  announcementId: string;
  type: AnnouncementType;
  title: string;
  body: string;
  severity: Severity;
  status: AnnouncementStatus;
  publishAt: string;
  startAt?: string;
  endAt?: string;
  pinned?: boolean;
  /** チャット画面の帯にも出す（既定: critical は true。設計 2026-09-10 dashboard v2 §10.4） */
  showInChat?: boolean;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AnnouncementsResponse {
  announcements: Announcement[];
  /** 現在有効なメンテナンス告知（通常一覧の件数に依存しない。issue #94 B1） */
  activeMaintenance?: Announcement[];
  serverTime: string;
}

export interface AnnouncementInput {
  type: AnnouncementType;
  title: string;
  body: string;
  severity: Severity;
  status: AnnouncementStatus;
  publishAt?: string;
  startAt?: string;
  endAt?: string;
  pinned?: boolean;
  showInChat?: boolean;
}

/**
 * 失敗した時は、利用者に出してよい日本語の文を持つ ApiRequestError を投げる（英語の本文は出さない）。
 * what は「何ができなかったか」（例: 「お知らせを読み込めませんでした」）。
 */
function request<T>(path: string, what: string, init?: RequestInit, describe?: typeof describeAnnouncementSaveFailure): Promise<T> {
  return requestApiJson<T>({ url: `${API_URL}${path}`, init, what, readToken: readIdToken, describe });
}

/** Public feed: currently-published announcements. */
export function getAnnouncements(limit = 10): Promise<AnnouncementsResponse> {
  return request<AnnouncementsResponse>(`/announcements?limit=${limit}`, 'お知らせを読み込めませんでした');
}

/** Admin: いま表示中の全件（公開中かつ未終了）。件数で切らない。「いま表示中」欄の戻し忘れ警告に使う。 */
export function listActiveAnnouncements(): Promise<{ announcements: Announcement[] }> {
  return request<{ announcements: Announcement[] }>(`/admin/announcements/active`, 'いま表示中のお知らせを読み込めませんでした');
}

/** Admin: one page of announcements across all statuses (newest publishAt first). nextToken は次ページ、null なら末尾。 */
export function listAllAnnouncements(
  options: { limit?: number; nextToken?: string | null } = {},
): Promise<{ announcements: Announcement[]; nextToken: string | null }> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.nextToken) params.set('nextToken', options.nextToken);
  const qs = params.toString();
  return request<{ announcements: Announcement[]; nextToken: string | null }>(`/admin/announcements${qs ? `?${qs}` : ''}`, 'お知らせの一覧を読み込めませんでした');
}

/** Admin: create. */
export function createAnnouncement(input: AnnouncementInput) {
  return request<{ announcementId: string; status: string }>(`/admin/announcements`, '保存できませんでした', {
    method: 'POST',
    body: JSON.stringify(input),
  }, describeAnnouncementSaveFailure);
}

/** Admin: update. */
export function updateAnnouncement(id: string, input: Partial<AnnouncementInput>) {
  return request<{ announcementId: string; status: string }>(`/admin/announcements/${id}`, '保存できませんでした', {
    method: 'PUT',
    body: JSON.stringify(input),
  }, describeAnnouncementSaveFailure);
}

/** Admin: 表示終了（削除ではなく endAt を今にする。履歴が残る） */
export function endAnnouncementNow(id: string) {
  return request<{ announcementId: string; status: string }>(`/admin/announcements/${id}`, '表示を終了できませんでした', {
    method: 'PUT',
    body: JSON.stringify({ endAt: new Date().toISOString() }),
  });
}

/** Admin: delete. */
export function deleteAnnouncement(id: string) {
  return request<{ message: string }>(`/admin/announcements/${id}`, '削除できませんでした', { method: 'DELETE' });
}

/** Relative time in Japanese ("3日前"), with absolute fallback for the title attr. */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const diffMs = now.getTime() - then.getTime();
  // Future timestamps (e.g. just-scheduled edge): show absolute, not "たった今"
  if (diffMs < 0) return absoluteTime(iso);
  const min = Math.floor(diffMs / 60000);
  if (min < 1) return 'たった今';
  if (min < 60) return `${min}分前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}時間前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}日前`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}週間前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}ヶ月前`;
  return `${Math.floor(days / 365)}年前`;
}

export function absoluteTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Days until a future date, floored at 0. Used for maintenance countdown. */
export function daysUntil(iso: string, now: Date = new Date()): number {
  const diff = new Date(iso).getTime() - now.getTime();
  return Math.max(0, Math.ceil(diff / (24 * 60 * 60 * 1000)));
}

/** Announcement is an active maintenance window right now. */
export function isMaintenanceActive(a: Announcement, now: Date = new Date()): boolean {
  if (a.type !== 'maintenance' || !a.startAt || !a.endAt) return false;
  const t = now.getTime();
  return new Date(a.startAt).getTime() <= t && t <= new Date(a.endAt).getTime();
}

/** 公開中かつ未終了（表示中）。予約は publishAt 到来で表示中扱い。 */
export function isVisibleNow(a: Announcement, now: Date = new Date()): boolean {
  if (a.status === 'draft') return false;
  const t = now.getTime();
  if (!a.publishAt || new Date(a.publishAt).getTime() > t) return false;
  if (a.endAt && new Date(a.endAt).getTime() < t) return false;
  return true;
}

/** チャット画面の帯に出すもの: showInChat の告知（メンテナンスは期間中だけ別扱い）。 */
export function isNoticeActiveInChat(a: Announcement, now: Date = new Date()): boolean {
  if (a.type === 'maintenance') return false;
  return a.showInChat === true && isVisibleNow(a, now);
}
