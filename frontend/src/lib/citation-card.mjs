// 本文の出典の印に触れたときに出すカードの中身と位置（純粋関数）。

const PAGE_TAIL = /^(.*\S)[ 　]+p\.([1-9][0-9]{0,3})$/u;
/** カードの幅の半分＋余白（文字の基準が 16px の時の px）。印がこれより端に近いときは、カードを端にそろえる */
const EDGE = 140;

/**
 * 印の title（numberCitedNames が入れた「資料名 p.N」）を、資料名とページに分ける。
 *
 * @param {unknown} title
 * @returns {{name: string, page: number|null}}
 */
export function citationCardParts(title) {
  const text = typeof title === 'string' ? title.trim() : '';
  const found = PAGE_TAIL.exec(text);
  if (!found) return { name: text, page: null };
  return { name: found[1], page: Number(found[2]) };
}

/**
 * カードを印のどちら側にそろえるか。回答の枠の端に近い印では、枠の外に切れないよう端にそろえる。
 *
 * @param {number} markCenter 印の中心の横位置
 * @param {number} frameLeft 回答の本文の左端
 * @param {number} frameRight 回答の本文の右端
 * @param {number} [scale] 文字の基準の倍率（文字の基準 ÷ 16px）。大きなモニターではカードも大きくなるので、端までの余裕も同じ倍率で見る
 * @returns {'left'|'center'|'right'}
 */
export function citationCardAlign(markCenter, frameLeft, frameRight, scale = 1) {
  if (![markCenter, frameLeft, frameRight].every(Number.isFinite)) return 'center';
  const edge = EDGE * (Number.isFinite(scale) && scale > 0 ? scale : 1);
  const toLeft = markCenter - frameLeft;
  const toRight = frameRight - markCenter;
  // 文字を大きくしている時に、枠が狭くて両方の端に近いなら、近いほうの端にそろえる（空きの広いほうへ伸ばす）。
  // 倍率が 1 の時は、今までどおり左を先に見る（動きを変えない）
  if (edge > EDGE && toLeft < edge && toRight < edge) return toLeft <= toRight ? 'left' : 'right';
  if (toLeft < edge) return 'left';
  if (toRight < edge) return 'right';
  return 'center';
}
