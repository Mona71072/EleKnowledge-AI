// 質問の文言から読み取った機種を、通常モードの「機種」に入れるかを決める（純粋関数）。
// 2026-11-13 itai 決定: 応答の modelFromQuestion を、未選択のときだけ選択に入れる。
// 2 問目以降の「それが〜」のように機種名のない質問でも絞り込みが続くようにするため。
import { KB_MODEL_TYPES } from '../data/kb-model-types.generated.mjs';

const KNOWN_MODEL_KEYS = new Set(KB_MODEL_TYPES.map(({ value }) => value));

/**
 * 「機種」に入れる値。入れないときは null。
 * 画面で選択済み・法令モード・選択肢にない値のときは入れない（画面の選択が最優先）。
 */
export function modelFromQuestionToSelect(modelFromQuestion, selectedModel, isLawMode) {
  if (isLawMode || selectedModel) return null;
  if (typeof modelFromQuestion !== 'string' || !KNOWN_MODEL_KEYS.has(modelFromQuestion)) return null;
  return modelFromQuestion;
}
