import React from 'react';
import { cn } from '@/lib/utils';

export type NoticeTone = 'info' | 'good' | 'caution' | 'problem' | 'plain';

const NOTICE_TONE_CLASSES: Record<NoticeTone, string> = {
  info: 'border-ds-primary bg-ds-primary-soft text-ds-primary-strong',
  good: 'border-transparent bg-ds-good-soft text-ds-good',
  caution: 'border-ds-caution-line bg-ds-caution-box text-ds-text',
  problem: 'border-ds-problem bg-ds-problem-soft text-ds-problem',
  plain: 'border-ds-line bg-white text-ds-text',
};

export interface NoticeProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: NoticeTone;
  children: React.ReactNode;
}

/** 案内の箱。意味の色の地と枠・角丸はカード（画面の共通デザイン基準 §2.4） */
export function Notice({ tone = 'plain', className, children, ...props }: NoticeProps) {
  return (
    <div className={cn('rounded-xl border px-4 py-3 text-sm', NOTICE_TONE_CLASSES[tone], className)} {...props}>
      {children}
    </div>
  );
}
