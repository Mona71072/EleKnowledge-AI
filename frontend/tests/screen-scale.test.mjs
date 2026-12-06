import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 画面の共通デザイン基準（docs/design-2026-11-19-screen-design-standard.md §2.6「大きなモニター」）。
// 大きなモニターでは、文字の基準（html の font-size）を幅に比例させて、画面全体を同じ比率で大きくする。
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

// 線の太さ・輪郭・影は、px のままでよい（細い線は、大きくしても細いままが正しい）
const PX_ALLOWED_UTILITY = /^-?(border|outline|ring|shadow|divide|stroke)(-|$)/;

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

/** style に直に書いた大きさ（`minHeight: '42px'` など）で、px を使っているもの */
export function pxInlineSizes(source) {
  const keys =
    '(?:fontSize|lineHeight|width|height|minWidth|maxWidth|minHeight|maxHeight|padding\\w*|margin\\w*|gap|rowGap|columnGap|top|left|right|bottom|inset\\w*)';
  const pattern = new RegExp(`\\b${keys}\\s*:\\s*(['"\`])[^'"\`]*\\d(?:\\.\\d+)?px[^'"\`]*\\1`, 'g');
  return [...source.matchAll(pattern)].map((match) => match[0]);
}

test('文字の基準は、幅 1536px を超えたら幅に比例する（上限 2.5 倍・下限は利用者の設定）', () => {
  // 100vw / 96 は、幅 1536px で 16px。下限の 100% は、ブラウザの文字の大きさの設定を生かす
  assert.match(css, /html\s*\{\s*font-size:\s*clamp\(100%,\s*calc\(100vw \/ 96\),\s*250%\);\s*\}/);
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

test('画面の大きさを px で直に書いていない（style の指定）', () => {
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
  assert.deepEqual(pxInlineSizes("style={{ minHeight: '42px', maxHeight: 'calc(100vh - 150px)', color: 'red' }}"), [
    "minHeight: '42px'",
    "maxHeight: 'calc(100vh - 150px)'",
  ]);
  assert.deepEqual(pxInlineSizes("style={{ minHeight: '2.625rem', border: '1px solid' }}"), []);
});
