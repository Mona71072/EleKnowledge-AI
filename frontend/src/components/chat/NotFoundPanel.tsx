import { ChoiceCard } from '@/components/ui/ChoiceCard';
import { Notice } from '@/components/ui/Notice';
import { notFoundNotice } from '@/lib/answer-evidence.mjs';

interface NotFoundPanelProps {
  /** 探した範囲（例: 「機種: AXIEZ-LINKs／資料の種類: 2 種」）。answer-evidence.mjs の searchedScopeText で作る */
  scopeText: string;
  /** 次の一手を出すか。最新の回答にだけ出す（古い回答では、今の絞り込みと当時の絞り込みが違いうるため） */
  showActions: boolean;
  /** 絞り込みがかかっているときだけ渡す。絞り込みを外し、質問を入力欄に戻す */
  onRetryWithoutFilters?: () => void;
  /** 資料の依頼（要望の送信画面を、資料の依頼の下書きつきで開く） */
  onRequestDocument: () => void;
  /** 上に本文がないとき true（区切りの線を出さない） */
  standalone?: boolean;
}

/**
 * 見つからない時の案内（完成イメージの画面 3。design-2026-11-17-target-experience.md §2.3）。
 * 見た目は画面の共通デザイン基準（design-2026-11-19-screen-design-standard.md）に合わせる。
 * 「もっと詳しく調べる」は出さない（#206 D11）。
 */
export function NotFoundPanel({
  scopeText,
  showActions,
  onRetryWithoutFilters,
  onRequestDocument,
  standalone = false,
}: NotFoundPanelProps) {
  return (
    <div className={`space-y-3 text-ds-text ${standalone ? '' : 'border-t border-ds-line pt-3'}`}>
      <div>
        <p className="text-lg font-bold leading-snug">{notFoundNotice(true)}</p>
        <p className="text-sm text-ds-sub">
          根拠のないまま答えることはしません。言い方を変えるか、資料の名前・機種・作業の場面などの手がかりを足して質問し直してください。下の方法も試せます。
        </p>
      </div>
      {showActions && (
        <>
          <Notice tone="plain" className="space-y-0.5">
            <p className="font-bold">探した範囲</p>
            <p>{scopeText}</p>
          </Notice>
          <div className="space-y-2">
            <p className="text-sm font-bold">次にできること</p>
            {/* カードが 1 枚（絞り込みなし）のときは幅いっぱいにする。2 列のままだと右半分が空く */}
            <div className={`grid grid-cols-1 gap-2.5 ${onRetryWithoutFilters ? 'sm:grid-cols-2' : ''}`}>
              {onRetryWithoutFilters && (
                <ChoiceCard
                  recommended
                  title="絞り込みを外して探す"
                  description="画面の絞り込みを外して、質問を入力欄に戻します。確かめて送信してください"
                  onClick={onRetryWithoutFilters}
                />
              )}
              <ChoiceCard
                title="この資料を入れてほしい"
                description="入れてほしい資料を書いて、担当者に送ります"
                onClick={onRequestDocument}
              />
            </div>
            {onRetryWithoutFilters && (
              <p className="text-xs text-ds-sub">質問に機種名が入っているときは、絞り込みを外しても、その機種の資料から探します。</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
