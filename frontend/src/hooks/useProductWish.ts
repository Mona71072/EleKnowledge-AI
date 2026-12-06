'use client';

import { useState } from 'react';
import { PRODUCT_WISH_TEXT_MAX, submitProductWish } from '@/lib/chat-failures';

/** 要望の送信画面の題と説明の種類（「この資料を入れてほしい」から開いたときは資料の依頼）。 */
export type ProductWishVariant = 'wish' | 'document_request';

/**
 * 要望の送信画面（ProductWishModal）の状態と、送信の処理。
 * チャット画面（page.tsx）から移した。表示は ProductWishModal、いつ開くかは画面が決める。
 *
 * @param currentSession いま開いている会話の ID（無ければ null。要望に添えて送る）
 * @param onSent 送信できたとき（画面が完了の案内を出す）
 */
export function useProductWish(currentSession: string | null, onSent: () => void) {
  const [wishOpen, setWishOpen] = useState(false);
  const [wishText, setWishText] = useState('');
  const [wishVariant, setWishVariant] = useState<ProductWishVariant>('wish');
  const [wishSubmitting, setWishSubmitting] = useState(false);
  const [wishSent, setWishSent] = useState(false);
  const [wishError, setWishError] = useState<string | null>(null);

  const handleSubmitWish = async () => {
    const text = wishText.trim();
    if (!text || wishSubmitting) return;
    if (text.length > PRODUCT_WISH_TEXT_MAX) {
      setWishError(`要望は ${PRODUCT_WISH_TEXT_MAX} 文字以内で入力してください`);
      return;
    }
    setWishSubmitting(true);
    setWishError(null);
    try {
      await submitProductWish(text, currentSession);
      setWishText('');
      setWishSent(true);
      onSent();
      window.setTimeout(() => {
        setWishOpen(false);
        setWishSent(false);
      }, 1800);
    } catch (err) {
      console.error('wish submit failed', err);
      setWishError('要望の送信に失敗しました。もう一度お試しください。');
    } finally {
      setWishSubmitting(false);
    }
  };

  const openWishModal = (variant: ProductWishVariant = 'wish') => {
    setWishVariant(variant);
    setWishError(null);
    setWishSent(false);
    setWishOpen(true);
  };

  const closeWishModal = () => {
    setWishOpen(false);
    setWishError(null);
    setWishSent(false);
  };

  return {
    wishOpen, wishText, wishVariant, wishSubmitting, wishSent, wishError,
    setWishText, handleSubmitWish, openWishModal, closeWishModal,
  };
}
