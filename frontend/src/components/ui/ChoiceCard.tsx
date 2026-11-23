'use client';

import React from 'react';
import { cn } from '@/lib/utils';

export interface ChoiceCardProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  /** 題（太字） */
  title: string;
  /** 12px の説明 */
  description?: string;
  /** 勧める 1 つだけ true にする（「情報・選択中」の色になる） */
  recommended?: boolean;
}

/**
 * 選択肢のカード（次の一手・振り分け先）。左寄せ・題と説明・高さ 64px 以上
 * （画面の共通デザイン基準 §2.4）。
 */
export const ChoiceCard = React.forwardRef<HTMLButtonElement, ChoiceCardProps>(
  ({ title, description, recommended = false, className, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      className={cn(
        'flex min-h-16 w-full flex-col justify-center rounded-xl border px-3.5 py-2.5 text-left text-sm transition-colors',
        'focus:outline-none focus:ring-2 focus:ring-ds-primary focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50',
        recommended
          ? 'border-ds-primary bg-ds-primary-soft text-ds-primary-strong hover:bg-ds-primary-soft/70'
          : 'border-ds-line bg-white text-ds-text hover:bg-ds-ground',
        className,
      )}
      {...props}
    >
      <span className="block font-bold">{title}</span>
      {description ? (
        <span className={cn('block text-xs', recommended ? 'text-ds-primary-strong' : 'text-ds-sub')}>{description}</span>
      ) : null}
    </button>
  ),
);

ChoiceCard.displayName = 'ChoiceCard';
