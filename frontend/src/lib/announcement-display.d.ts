export function announcementTypeMeta(value: unknown): { label: string; icon: string };
export function announcementSeverityMeta(value: unknown): { label: string; icon: string; className: string; bannerClassName: string };
export function announcementStatusMeta(status: unknown, endAt: string | undefined, now: Date): { label: string; className: string; dotClass: string };
export function announcementDate(iso: string): string;
export function loadReadAnnouncementIds(key: string, storage?: Pick<Storage, 'getItem'>): string[];
export function markAnnouncementRead(key: string, id: string, currentIds: string[], storage?: Pick<Storage, 'getItem' | 'setItem'>): string[];
