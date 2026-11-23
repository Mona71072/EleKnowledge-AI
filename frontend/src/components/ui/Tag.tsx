import React from 'react';
import { cn } from '@/lib/utils';

/** 意味の色（画面の共通デザイン基準 §2.1）。色だけで区別せず、必ず文字を添える */
export type Tone = 'info' | 'good' | 'caution' | 'problem' | 'law' | 'neutral';

export const TAG_TONE_CLASSES: Record<Tone, string> = {
  info: 'bg-ds-primary-soft text-ds-primary-strong',
  good: 'bg-ds-good-soft text-ds-good',
  caution: 'bg-ds-caution-soft text-ds-caution',
  problem: 'bg-ds-problem-soft text-ds-problem',
  law: 'bg-ds-law-soft text-ds-law',
  neutral: 'bg-ds-line-soft text-ds-text',
};

export interface TagProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  children: React.ReactNode;
}

/** 印（資料の種類・状態）。角丸 4px・12px の太字（画面の共通デザイン基準 §2.4） */
export function Tag({ tone = 'neutral', className, children, ...props }: TagProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded px-2 py-0.5 text-xs font-bold',
        TAG_TONE_CLASSES[tone],
        className,
      )}
      {...props}
    >
      {children}
    </span>
  );
}
