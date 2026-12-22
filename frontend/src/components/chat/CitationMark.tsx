'use client';

import { useRef, useState } from 'react';
import { citationCardParts, citationCardAlign } from '@/lib/citation-card.mjs';

/**
 * 本文の出典の印と、参考資料の行の番号で同じ見た目を使う（どの印がどの行かを目で結べるように）。
 * 形は、資料に基づいて答えるチャット（NotebookLM・Perplexity）にならう: 枠なし・薄い地・丸・小さめの数字。
 * 本文より目立たせず、触れたとき・キーボードで選んだときだけ主色にする（itai 2026-11-19）。
 */
export const CITATION_MARK_CLASS =
  'mx-0.5 inline-flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full bg-ds-line px-1.5 align-[0.1em] text-[0.6875rem] font-medium leading-none text-ds-sub no-underline transition-colors hover:bg-ds-primary hover:text-white focus-visible:bg-ds-primary focus-visible:text-white focus-visible:outline-none';

const ALIGN_CLASS = {
  left: 'left-0',
  center: 'left-1/2 -translate-x-1/2',
  right: 'right-0',
} as const;

interface CitationMarkProps {
  href?: string;
  /** 番号（「1」「12」） */
  label: string;
  /** numberCitedNames が入れた「資料名 p.N」 */
  title: string;
}

/**
 * 本文の出典の印（番号だけの小さい丸）。触れる・キーボードで選ぶと、資料名とページの小さいカードを印の上に出す。
 * 押すと資料の該当ページを開く（カードは案内だけで、押す先は印そのもの）。
 * 抜粋はカードに出さない（資料を横に並べて見る機能を作るときに、そこで見せる）。
 */
export function CitationMark({ href, label, title }: CitationMarkProps) {
  const anchor = useRef<HTMLAnchorElement>(null);
  const [align, setAlign] = useState<keyof typeof ALIGN_CLASS>('center');
  const { name, page } = citationCardParts(title);
  // 回答の端に近い印では、カードが枠の外に切れないよう左右に寄せる
  const place = () => {
    const mark = anchor.current;
    const frame = mark?.closest('.chat-markdown');
    if (!mark || !frame) return;
    const markRect = mark.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    // 大きなモニターでは文字の基準が大きくなり、カードも大きくなる。端までの余裕を同じ倍率で見る
    const scale = (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16;
    setAlign(citationCardAlign(markRect.left + markRect.width / 2, frameRect.left, frameRect.right, scale));
  };
  return (
    <span className="group/cite relative inline-block" onMouseEnter={place} onFocus={place}>
      <a
        ref={anchor}
        href={href}
        aria-label={`資料 ${label}（${title}）を開く`}
        className={CITATION_MARK_CLASS}
        target="_blank"
        rel="noopener noreferrer"
      >
        {label}
      </a>
      <span
        aria-hidden
        className={`pointer-events-none absolute bottom-full z-20 mb-1.5 hidden w-max max-w-[16.25rem] rounded-lg border border-ds-line bg-white px-3 py-2 text-left text-xs font-normal not-italic leading-relaxed text-ds-text shadow-md group-hover/cite:block group-focus-within/cite:block ${ALIGN_CLASS[align]}`}
      >
        <span className="block break-words font-medium">{name}</span>
        <span className="block text-ds-sub">{page ? `p.${page} を開く` : '資料を開く'}</span>
      </span>
    </span>
  );
}
