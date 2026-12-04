const TYPE_META = {
  update: { label: 'アップデート', icon: '✨' },
  maintenance: { label: 'メンテナンス', icon: '🔧' },
  notice: { label: 'お知らせ', icon: 'ℹ️' },
};
const UNKNOWN_TYPE = { label: '種別不明', icon: '？' };

// Severity uses icon + label + color (never color alone) — WCAG 1.4.1.
const SEVERITY_META = {
  info: {
    label: '情報',
    icon: 'ℹ️',
    className: 'text-blue-800 bg-blue-50 border-blue-200',
    bannerClassName: 'bg-blue-50 border-blue-300 text-blue-900',
  },
  warning: {
    label: '注意',
    icon: '⚠️',
    className: 'text-amber-900 bg-amber-50 border-amber-300',
    bannerClassName: 'bg-amber-50 border-amber-400 text-amber-900',
  },
  critical: {
    label: '重要',
    icon: '⛔',
    className: 'text-red-800 bg-red-50 border-red-300',
    bannerClassName: 'bg-red-50 border-red-400 text-red-900',
  },
};
const UNKNOWN_SEVERITY = {
  label: '重要度不明',
  icon: '？',
  className: 'text-gray-700 bg-gray-50 border-gray-300',
  bannerClassName: 'bg-gray-50 border-gray-300 text-gray-900',
};

const STATUS_BADGE = {
  published: { label: '公開', className: 'text-green-700 bg-green-50 border-green-200', dotClass: 'bg-green-500' },
  scheduled: { label: '予約', className: 'text-amber-800 bg-amber-50 border-amber-300', dotClass: 'bg-amber-400' },
  draft: { label: '下書き', className: 'text-gray-600 bg-gray-50 border-gray-200', dotClass: 'bg-gray-400' },
};
const ENDED_STATUS = { label: '終了', className: 'text-gray-500 bg-gray-50 border-gray-200', dotClass: 'bg-gray-300' };
const UNKNOWN_STATUS = { label: '状態不明', className: 'text-gray-700 bg-gray-50 border-gray-300', dotClass: 'bg-gray-500' };

function enumMeta(metadata, value, fallback) {
  return typeof value === 'string' && Object.hasOwn(metadata, value) ? metadata[value] : fallback;
}

export function announcementTypeMeta(value) {
  return enumMeta(TYPE_META, value, UNKNOWN_TYPE);
}

export function announcementSeverityMeta(value) {
  return enumMeta(SEVERITY_META, value, UNKNOWN_SEVERITY);
}

export function announcementStatusMeta(status, endAt, now) {
  if ((status === 'published' || status === 'scheduled') && endAt && new Date(endAt).getTime() < now.getTime()) {
    return ENDED_STATUS;
  }
  return enumMeta(STATUS_BADGE, status, UNKNOWN_STATUS);
}

/** Format a publication date in Japan, independent of the browser time zone. */
export function announcementDate(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '日付不明';
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

/** Load only valid read IDs; unavailable or malformed storage is treated as empty. */
export function loadReadAnnouncementIds(key, storage) {
  try {
    const ids = JSON.parse((storage ?? globalThis.localStorage).getItem(key) ?? '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))] : [];
  } catch {
    return [];
  }
}

/** Mark one item read, merging other tabs' IDs and retaining an in-memory fallback. */
export function markAnnouncementRead(key, id, currentIds, storage) {
  const ids = [...new Set([...currentIds, ...loadReadAnnouncementIds(key, storage), id])];
  try {
    (storage ?? globalThis.localStorage).setItem(key, JSON.stringify(ids));
  } catch {
    // Storage can be blocked or full; the caller still updates its visible state.
  }
  return ids;
}
