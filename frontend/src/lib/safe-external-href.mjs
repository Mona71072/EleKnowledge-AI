/**
 * 外部リンクとして開いてよい URL だけを返す。https: 以外（http: / javascript: / data: / 相対パスなど）は undefined。
 * SECURITY: 保存済みの引用元 URI がそのまま `<a href>` になるため、スクリプト実行系のスキームを通さない。
 * http: も通さない（2026-12-01）。資料の置き場所は S3（中継ページ /doc 経由）と e-Gov（https）だけで、
 * 暗号化されない http のリンクを開かせる理由が無いため。
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function safeExternalHref(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // 「https:example.com/a」のように // の無い形は、URL としては読めても、ブラウザはいまのページからの相対パスとして開く
  if (!/^https:\/\//iu.test(trimmed)) return undefined;
  try {
    const { protocol } = new URL(trimmed);
    return protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}
