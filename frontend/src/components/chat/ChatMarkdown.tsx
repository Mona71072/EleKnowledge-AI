import { CitationMark } from '@/components/chat/CitationMark';
import type { Components } from 'react-markdown';

/**
 * 回答の本文（Markdown）の要素ごとの見た目。チャット画面から切り出したもの（見た目は変えていない）。
 */
export const markdownComponents: Components = {
    p: ({ children }: any) => <p className="mb-3 last:mb-0 leading-relaxed">{children}</p>,
    h1: ({ children }: any) => <h1 className="text-xl font-bold mb-3 mt-3 first:mt-0">{children}</h1>,
    h2: ({ children }: any) => <h2 className="text-lg font-bold mb-2 mt-3 first:mt-0">{children}</h2>,
    h3: ({ children }: any) => <h3 className="text-base font-semibold mb-2 mt-2 first:mt-0">{children}</h3>,
    ul: ({ children }: any) => <ul className="list-disc list-inside mb-2 space-y-1">{children}</ul>,
    ol: ({ children }: any) => <ol className="list-decimal list-inside mb-2 space-y-1">{children}</ol>,
    // 項目の間に空行がある箇条書き（<li><p>…</p></li>）でも、行頭の「・」と本文を同じ行に並べる（オン・オフ両方）
    li: ({ children }: any) => <li className="ml-2 [&>p:first-child]:inline">{children}</li>,
    code: ({ children, className, ...props }: any) => {
      const isInline = !className;
      if (isInline) {
        return <code className="bg-gray-100 px-1.5 py-0.5 rounded text-sm font-mono text-blue-600" {...props}>{children}</code>;
      }
      return <code className="block bg-gray-900 text-gray-100 p-3 rounded-lg text-sm font-mono overflow-x-auto mb-3" {...props}>{children}</code>;
    },
    pre: ({ children }: any) => {
      const child = children as any;
      if (child?.props?.className?.includes('language-')) {
        return <pre className="bg-gray-900 text-gray-100 p-3 rounded-lg overflow-x-auto mb-3">{children}</pre>;
      }
      return <pre className="bg-gray-100 p-3 rounded-lg overflow-x-auto mb-3">{children}</pre>;
    },
    blockquote: ({ children }: any) => <blockquote className="border-l-4 border-blue-500 pl-4 italic my-3 text-gray-600">{children}</blockquote>,
    a: ({ href, children }: any) => <a href={href} className="text-blue-600 hover:text-blue-700 underline" target="_blank" rel="noopener noreferrer">{children}</a>,
    strong: ({ children }: any) => <strong className="font-semibold">{children}</strong>,
    em: ({ children }: any) => <em className="italic">{children}</em>,
    // テーブル関連コンポーネント（グラフ・図表を綺麗に表示）
    table: ({ children }: any) => (
      <div className="overflow-x-auto my-6 rounded-xl border border-gray-200 shadow-lg bg-white">
        <table className="min-w-full border-collapse">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }: any) => (
      <thead className="bg-gradient-to-r from-blue-50 to-indigo-50 border-b-2 border-blue-200">{children}</thead>
    ),
    tbody: ({ children }: any) => (
      <tbody className="bg-white [&>tr:nth-child(even)]:bg-gray-50">{children}</tbody>
    ),
    tr: ({ children }: any) => (
      <tr className="hover:bg-blue-100 hover:shadow-sm transition-all duration-150 border-b border-gray-200 last:border-b-0">{children}</tr>
    ),
    th: ({ children }: any) => (
      <th className="px-6 py-4 text-left text-sm font-semibold text-gray-800 uppercase tracking-wider bg-gradient-to-r from-blue-50 to-indigo-50 border-r border-blue-200 last:border-r-0 whitespace-nowrap">{children}</th>
    ),
    td: ({ children }: any) => (
      <td className="px-6 py-4 text-sm text-gray-700 border-r border-gray-200 last:border-r-0 align-top leading-relaxed">{children}</td>
    ),
    // 画像コンポーネント
    img: ({ src, alt, ...props }: any) => (
      <img
        src={src}
        alt={alt || ''}
        className="max-w-full h-auto rounded-lg shadow-md my-4 border border-gray-200"
        {...props}
      />
    ),
  };

/**
 * 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のときの本文の見た目。
 * 並びと大きさはオフと同じにし、色だけを画面の共通デザイン基準（ds-）にする（グラデーションと個別の色を使わない）。
 */
// 本文の出典の印の見た目は CitationMark に置く（参考資料の行の番号と同じ形）
export { CITATION_MARK_CLASS } from '@/components/chat/CitationMark';

export const answerFirstMarkdownComponents: Components = {
  ...markdownComponents,
  code: ({ children, className, ...props }: any) => {
    const isInline = !className;
    if (isInline) {
      return <code className="bg-ds-ground px-1.5 py-0.5 rounded text-sm font-mono text-ds-text" {...props}>{children}</code>;
    }
    return <code className="block bg-ds-text text-white p-3 rounded-lg text-sm font-mono overflow-x-auto mb-3" {...props}>{children}</code>;
  },
  pre: ({ children }: any) => {
    const child = children as any;
    if (child?.props?.className?.includes('language-')) {
      return <pre className="bg-ds-text text-white p-3 rounded-lg overflow-x-auto mb-3">{children}</pre>;
    }
    return <pre className="bg-ds-ground p-3 rounded-lg overflow-x-auto mb-3">{children}</pre>;
  },
  blockquote: ({ children }: any) => <blockquote className="border-l-4 border-ds-line pl-4 italic my-3 text-ds-sub">{children}</blockquote>,
  // 本文の出典の印（「[1]」。numberCitedNames が作る。title に「資料名 p.N」が入っている）は、番号だけの小さい印にする
  a: ({ href, title, children }: any) => {
    const label = Array.isArray(children) ? children.join('') : children;
    if (title && typeof label === 'string' && /^\d{1,3}$/.test(label)) {
      return <CitationMark href={href} label={label} title={title} />;
    }
    return <a href={href} className="text-ds-primary-strong hover:text-ds-primary underline" target="_blank" rel="noopener noreferrer">{children}</a>;
  },
  table: ({ children }: any) => (
    <div className="overflow-x-auto my-6 rounded-xl border border-ds-line bg-white">
      <table className="min-w-full border-collapse">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }: any) => (
    <thead className="bg-ds-ground border-b-2 border-ds-line">{children}</thead>
  ),
  tbody: ({ children }: any) => (
    <tbody className="bg-white [&>tr:nth-child(even)]:bg-ds-ground">{children}</tbody>
  ),
  tr: ({ children }: any) => (
    <tr className="hover:bg-ds-primary-soft transition-colors duration-150 border-b border-ds-line last:border-b-0">{children}</tr>
  ),
  th: ({ children }: any) => (
    <th className="px-6 py-4 text-left text-sm font-semibold text-ds-text uppercase tracking-wider bg-ds-ground border-r border-ds-line last:border-r-0 whitespace-nowrap">{children}</th>
  ),
  td: ({ children }: any) => (
    <td className="px-6 py-4 text-sm text-ds-text border-r border-ds-line last:border-r-0 align-top leading-relaxed">{children}</td>
  ),
  // 画像はオフと同じもの（<img> の警告を増やさないため。回答に画像が入ることはまれ）
};

/**
 * Markdownテーブルの崩れを自動補正するユーティリティ
 */
export const normalizeTableMarkdown = (text: string): string => {
  if (!text) return text;

  let normalized = text;

  // パターン1: ヘッダー行と区切り行が同一行にある場合
  // 例: | A | B | C | |---|---| -> | A | B | C |\n|---|---|---|
  normalized = normalized.replace(
    /(\|(?:[^\n|]+\|)+)\s*\|\s*(-{2,}[^|]*\|(?:\s*-{2,}[^|]*\|)*)/g,
    (_match, header) => {
      const cols = header.split("|").filter((c: string) => c.trim()).length;
      const separator = Array(cols).fill("---").join(" | ");
      return `${header.trim()}\n| ${separator} |`;
    }
  );

  // パターン2: 区切り行とデータ行が同一行にある場合
  // 例: |---|---| | データ1 | 値1 | 値2 | -> |---|---|\n| データ1 | 値1 | 値2 |
  normalized = normalized.replace(
    /(\|\s*-{2,}[^|]*\|(?:\s*-{2,}[^|]*\|)*)\s+(\|(?:[^\n|]+\|)+)/g,
    (_match, sep, dataRow) => `${sep.trim()}\n${dataRow.trim()}`
  );

  // パターン3: データ行が同一行に詰まっている場合
  // 例: | A | B | C | | D | E | F | -> | A | B | C |\n| D | E | F |
  normalized = normalized.replace(
    /(\|(?:[^\n|]+\|)+)\s+(?=\|(?:[^\n|]+\|)+)/g,
    (_match, row) => `${row.trim()}\n`
  );

  // 余分な連続改行を整理
  normalized = normalized.replace(/\n{3,}/g, "\n\n");

  return normalized;
};
