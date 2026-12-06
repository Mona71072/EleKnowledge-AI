import type { Dispatch, SetStateAction } from 'react';
import { Chip } from '@/components/ui';
import { modelChipLabel } from '@/lib/answer-evidence.mjs';
import { ALL_MODEL_TYPES } from '@/data/kbModelTypes';

// オンのときの絞り込みの選択中チップ（資料の種類・機種・質問から読み取った機種で同じ見た目。情報・選択中の色）
const SELECTED_CHIP_CLASS =
  'inline-flex min-h-7 items-center gap-1 rounded-full border border-ds-primary bg-ds-primary-soft px-3 py-1 text-xs text-ds-primary-strong transition-colors hover:bg-white';

// value は Knowledge Base の実 category 値に対応する安定キー
// 並び: 本命（C / TI / 据付基準）を先に、その他は後。
const CATEGORY_OPTIONS = [
  { value: 'spec', label: 'C資料' },
  { value: 'tech_info', label: 'TI' },
  { value: 'std', label: '据付基準' },
  { value: 'drawing', label: '据付場用図' },
  { value: 'incident', label: '災害事例集' },
  { value: 'qsheet', label: 'Qシート' },
  { value: 'note', label: '据付ノート' },
  { value: 'site_agent', label: '現場代理人業務マニュアル' },
  { value: 'quality_mgmt', label: '品質管理業務マニュアル' },
  // w_doc(W資料) は実機確認 2026-08-26 で選択時0件（全5件が取扱機種スコープ対象外）のため
  // 業務判断（HANDLED追加 or スコープ例外化）が出るまで非掲載。API上は有効なキー。
];

interface ChatFilterBarProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  filtersOpen: boolean;
  setFiltersOpen: Dispatch<SetStateAction<boolean>>;
  /** 資料カテゴリは複数選択。未選択＝全資料検索 */
  selectedCategories: string[];
  setSelectedCategories: Dispatch<SetStateAction<string[]>>;
  /** 機種は ALL_MODEL_TYPES の項目を単一選択 */
  selectedModel: string;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  /** 質問から読み取って「機種」に入れた値（画面で選び直したら空にする） */
  modelPickedFromQuestion: string;
  setModelPickedFromQuestion: Dispatch<SetStateAction<string>>;
}

/**
 * 入力欄の上の絞り込み（ボタン、選択中のチップ、開いたときの資料・機種の選択）。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 */
export function ChatFilterBar({
  answerFirst,
  filtersOpen,
  setFiltersOpen,
  selectedCategories,
  setSelectedCategories,
  selectedModel,
  setSelectedModel,
  modelPickedFromQuestion,
  setModelPickedFromQuestion,
}: ChatFilterBarProps) {
  const selectedModelOption =
    ALL_MODEL_TYPES.find((o) => o.value === selectedModel) || null;
  const selectedModelLabel = selectedModelOption?.label || selectedModel;

  return (
              <div className="mb-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setFiltersOpen((v) => !v)}
                    aria-expanded={filtersOpen}
                    className={
                      answerFirst
                        ? `inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-ds-primary ${filtersOpen || selectedCategories.length > 0 || selectedModel ? 'border-ds-primary bg-ds-primary-soft text-ds-primary-strong' : 'border-ds-line bg-white text-ds-text hover:bg-ds-ground'}`
                        : `inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                      filtersOpen || selectedCategories.length > 0 || selectedModel
                        ? 'border-blue-300 bg-blue-50 text-blue-700'
                        : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'
                    }`}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
                    </svg>
                    絞り込み
                    {(selectedCategories.length > 0 || !!selectedModel) && (
                      <span
                        className={
                          answerFirst
                            ? 'inline-flex items-center justify-center rounded-full bg-ds-primary text-white text-xs font-bold min-w-5 h-5 px-1'
                            : 'inline-flex items-center justify-center rounded-full bg-blue-600 text-white text-[0.625rem] font-bold min-w-[1.125rem] h-[1.125rem] px-1'
                        }
                      >
                        {selectedCategories.length + (selectedModel ? 1 : 0)}
                      </span>
                    )}
                    <svg className={`w-3 h-3 transition-transform ${filtersOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>

                  {/* Selected filters shown as removable pills while collapsed */}
                  {!filtersOpen &&
                    selectedCategories.map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setSelectedCategories((prev) => prev.filter((x) => x !== v))}
                        className={
                          answerFirst
                            ? SELECTED_CHIP_CLASS
                            : 'inline-flex items-center gap-1 rounded-full bg-blue-100 text-blue-800 text-xs px-2.5 py-1 hover:bg-blue-200 transition-colors'
                        }
                        title="クリックで解除"
                      >
                        {CATEGORY_OPTIONS.find((o) => o.value === v)?.label || v}
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    ))}
                  {!filtersOpen && selectedModel && answerFirst && modelPickedFromQuestion === selectedModel && (
                    <button
                      type="button"
                      onClick={() => setFiltersOpen(true)}
                      className={SELECTED_CHIP_CLASS}
                      title="クリックで機種を選び直す"
                    >
                      {modelChipLabel(selectedModelLabel, true, true)}
                    </button>
                  )}
                  {!filtersOpen && selectedModel && !(answerFirst && modelPickedFromQuestion === selectedModel) && (
                    <button
                      type="button"
                      onClick={() => setSelectedModel('')}
                      className={
                        answerFirst
                          ? SELECTED_CHIP_CLASS
                          : 'inline-flex items-center gap-1 rounded-full bg-indigo-100 text-indigo-800 text-xs px-2.5 py-1 hover:bg-indigo-200 transition-colors'
                      }
                      title="クリックで解除"
                    >
                      {modelChipLabel(selectedModelLabel, false, answerFirst)}
                      <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  )}

                  {(selectedCategories.length > 0 || selectedModel) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCategories([]);
                        setSelectedModel('');
                      }}
                      className={answerFirst ? 'inline-flex min-h-9 items-center gap-1 text-xs text-ds-sub transition-colors hover:text-ds-text' : 'inline-flex items-center gap-1 text-xs text-gray-500 transition-colors hover:text-gray-700'}
                    >
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                      すべてクリア
                    </button>
                  )}
                </div>

                {filtersOpen && (
                  <div className={answerFirst ? 'mt-2 rounded-xl border border-ds-line bg-ds-ground p-3 space-y-2.5' : 'mt-2 rounded-lg border border-gray-200 bg-gray-50 p-3 space-y-2.5'}>
                    <div className="flex items-start gap-2">
                      <span className={answerFirst ? 'flex-shrink-0 text-xs font-medium text-ds-sub mt-1' : 'flex-shrink-0 text-xs font-medium text-gray-500 mt-1'}>資料</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {CATEGORY_OPTIONS.map((opt) => (
                          <Chip
                            key={opt.value}
                            active={selectedCategories.includes(opt.value)}
                            onClick={() =>
                              setSelectedCategories((prev) =>
                                prev.includes(opt.value)
                                  ? prev.filter((v) => v !== opt.value)
                                  : [...prev, opt.value]
                              )
                            }
                          >
                            {opt.label}
                          </Chip>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className={answerFirst ? 'text-xs font-medium text-ds-sub' : 'text-xs font-medium text-gray-500'}>機種</span>
                        {selectedModel && (
                          <button
                            type="button"
                            onClick={() => setSelectedModel('')}
                            className={answerFirst ? '-my-2 inline-flex min-h-9 items-center text-xs text-ds-sub hover:text-ds-text' : 'text-[0.6875rem] text-gray-500 hover:text-gray-700'}
                          >
                            すべての機種に戻す
                          </button>
                        )}
                      </div>

                      {selectedModelOption && (
                        <p className={answerFirst ? 'text-xs text-ds-primary-strong bg-ds-primary-soft border border-ds-line rounded-lg px-2 py-1' : 'text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-1'}>
                          選択中: <span className="font-medium">{selectedModelOption.label}</span>
                          <span className={answerFirst ? 'text-ds-sub ml-1' : 'text-indigo-500 ml-1'}>
                            （名前の完全一致。対象: {selectedModelOption.targets.join(' / ')}。共通資料も含む）
                          </span>
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5">
                        {ALL_MODEL_TYPES.map((opt) => (
                          <Chip
                            key={opt.value}
                            active={selectedModel === opt.value}
                            onClick={() =>
                              {
                                setModelPickedFromQuestion('');
                                setSelectedModel((prev) => (prev === opt.value ? '' : opt.value));
                              }
                            }
                          >
                            {opt.label}
                          </Chip>
                        ))}
                      </div>
                      <p className={answerFirst ? 'text-xs text-ds-sub' : 'text-[0.6875rem] text-gray-400'}>
                        取扱機種の絞り込み 6 項目のみ表示しています（未指定でも取扱外機種の資料は検索対象外です）
                      </p>
                    </div>
                  </div>
                )}
              </div>
  );
}
