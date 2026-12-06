import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 画面の共通デザイン基準（docs/design-2026-11-19-screen-design-standard.md §2.6「大きなモニター」）。
// 大きなモニターでは、文字の基準（html の font-size）を幅に合わせて大きくし、画面全体を同じ比率で大きくする。
// 大きさを px で直に書くと、そこだけ小さいまま残る。新しい画面で同じ手戻りを出さないために、ここで止める。

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const css = readFileSync(path.join(SRC, 'app', 'globals.css'), 'utf8');

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx|ts|mjs)$/.test(name) && !/\.d\.(ts|mts)$/.test(name)) out.push(full);
  }
  return out;
}

// 線の太さ・輪郭・影は、px のままでよい（細い線は、大きくしても細いままが正しい）。
// border-spacing のように、名前が border で始まっても線の太さでないものは通さない
const PX_ALLOWED_UTILITY = /^-?(border(-[xytrblse])?|outline(-offset)?|ring(-offset)?|shadow|divide-[xy]|stroke)$/;

/** Tailwind の任意の値（`text-[11px]` など）で、px を使っているもの */
export function pxArbitraryValues(source) {
  const found = [];
  for (const match of source.matchAll(/(-?[a-z][a-z0-9:-]*)-\[([^\]\s]*\d(?:\.\d+)?px[^\]\s]*)\]/g)) {
    const utility = match[1].split(':').pop();
    if (PX_ALLOWED_UTILITY.test(utility)) continue;
    found.push(match[0]);
  }
  return found;
}

const SIZE_KEYS =
  '(?:fontSize|lineHeight|width|height|minWidth|maxWidth|minHeight|maxHeight|padding\\w*|margin\\w*|gap|rowGap|columnGap|top|left|right|bottom|inset\\w*)';
// 文字列で書いた px（`minHeight: '42px'`・`maxHeight: 'calc(100vh - 150px)'`）
const PX_STRING = new RegExp('\\b' + SIZE_KEYS + '\\s*:\\s*([\'"`])[^\'"`]*\\d(?:\\.\\d+)?px[^\'"`]*\\1', 'g');
// 数だけの指定（`maxHeight: 200`・`top: -8`）。React が px として出す。0 は単位が要らないので通す。
// lineHeight は、数だけなら倍率（単位なし）なので、ここでは見ない
const NUMBER_KEYS = SIZE_KEYS.replace('lineHeight|', '');
const PX_NUMBER = new RegExp('\\b' + NUMBER_KEYS + '\\s*:\\s*(?!-?0\\s*[,}\\n])-?\\d+(?:\\.\\d+)?\\s*(?=[,}\\n])', 'g');
// 要素の style に直に入れる指定（`el.style.height = '42px'`）。線の太さ・輪郭・影だけは px のままでよい
const PX_ASSIGNED = /\.style\.([A-Za-z]+)\s*=\s*(['"`])[^'"`]*\d(?:\.\d+)?px[^'"`]*\2/g;
const PX_ALLOWED_PROPERTY =
  /^(border((Top|Right|Bottom|Left)|(Inline|Block)(Start|End)?)?(Width)?|outline(Width|Offset)?|boxShadow)$/;

/** style などに直に書いた大きさで、px になるもの */
export function pxInlineSizes(source) {
  const assigned = [...source.matchAll(PX_ASSIGNED)].filter((match) => !PX_ALLOWED_PROPERTY.test(match[1]));
  return [...source.matchAll(PX_STRING), ...source.matchAll(PX_NUMBER), ...assigned].map((match) => match[0].trim());
}

test('文字の基準は、幅 1536px を超えたら幅に合わせて大きくなる（上限は利用者の設定の 2.5 倍）', () => {
  // 幅 1536px でちょうど 1rem。html の font-size に書いた rem は、ブラウザの文字の大きさの設定（既定は 16px）を指す。
  // 既定の設定なら、幅 2560px で約 26.7px、幅 3840px で 40px（上限）
  assert.match(css, /html\s*\{\s*font-size:\s*clamp\(1rem,\s*calc\(1rem \+ \(100vw - 1536px\) \/ 96\),\s*2\.5rem\);\s*\}/);
});

test('画面の大きさを px で直に書いていない（Tailwind の任意の値）', () => {
  const offenders = [];
  for (const file of sourceFiles(SRC)) {
    for (const hit of pxArbitraryValues(readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(SRC, file)}: ${hit}`);
    }
  }
  assert.deepEqual(offenders, [], 'px ではなく rem で書く（16px = 1rem）。線の太さだけは px のままでよい');
});

test('画面の大きさを px で直に書いていない（style などの指定）', () => {
  const offenders = [];
  for (const file of sourceFiles(SRC)) {
    for (const hit of pxInlineSizes(readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(SRC, file)}: ${hit}`);
    }
  }
  assert.deepEqual(offenders, [], 'px ではなく rem で書く（16px = 1rem）');
});

test('検査そのものが、px の直書きを見つけられる', () => {
  assert.deepEqual(pxArbitraryValues('<p className="text-[11px] sm:max-w-[260px] border-l-[5px] min-h-[calc(100vh-80px)]">'), [
    'text-[11px]',
    'sm:max-w-[260px]',
    'min-h-[calc(100vh-80px)]',
  ]);
  assert.deepEqual(pxArbitraryValues('<p className="text-[0.6875rem] max-w-[70%] grid-cols-[auto_12.5rem_1fr]">'), []);
  // 名前が border で始まっても、線の太さでないものは止める
  assert.deepEqual(pxArbitraryValues('<table className="border-spacing-[8px] border-l-[5px] ring-offset-[2px]">'), [
    'border-spacing-[8px]',
  ]);
  assert.deepEqual(pxInlineSizes("style={{ minHeight: '42px', maxHeight: 'calc(100vh - 150px)', color: 'red' }}"), [
    "minHeight: '42px'",
    "maxHeight: 'calc(100vh - 150px)'",
  ]);
  assert.deepEqual(pxInlineSizes("style={{ minHeight: '2.625rem', border: '1px solid' }}"), []);
  // 数だけの指定も、React が px として出すので止める（0 は通す）
  assert.deepEqual(pxInlineSizes('style={{ maxHeight: 200, top: 0, opacity: 0.5 }}'), ['maxHeight: 200']);
  // 負の数も px になる。lineHeight の数だけの指定は倍率なので通す
  assert.deepEqual(pxInlineSizes('style={{ lineHeight: 1.5, top: -8 }}'), ['top: -8']);
  // 要素の style に直に入れる px も止める。計算した値を入れるもの（テンプレート文字列の式）は通す
  assert.deepEqual(pxInlineSizes("el.style.height = '42px'; el.style.height = 'auto';"), [".style.height = '42px'"]);
  assert.deepEqual(pxInlineSizes('el.style.height = `${Math.min(el.scrollHeight, limit)}px`;'), []);
  assert.deepEqual(pxInlineSizes("el.style.borderWidth = '1px'; el.style.borderInlineStartWidth = '1px';"), []);
  assert.deepEqual(pxInlineSizes("el.style.borderSpacing = '8px';"), [".style.borderSpacing = '8px'"]);
});
