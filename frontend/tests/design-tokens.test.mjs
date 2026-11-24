import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 画面の共通デザイン基準（docs/design-2026-11-19-screen-design-standard.md §2.1）の値。
// 文書は別ブランチ（共同確認の PR）にあるので、ここに写して globals.css と照合する。
const TOKENS = {
  'ground': '#F4F5F7',
  'line': '#DDE1E7',
  'line-soft': '#EEF0F3',
  'text': '#17202B',
  'sub': '#556070',
  'primary': '#1D5BD8',
  'primary-strong': '#1746A8',
  'primary-soft': '#E8EFFC',
  'good': '#1B6B3A',
  'good-soft': '#E1F3E7',
  'caution': '#8A4B00',
  'caution-soft': '#FCEFD6',
  'caution-box': '#FFF8EA',
  'caution-line': '#E9C98A',
  'problem': '#A32626',
  'problem-soft': '#FBE6E6',
  'law': '#0F5E5A',
  'law-soft': '#DDF2EF',
  'admin': '#17202B',
};

const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

test('基準の色が globals.css の変数にあり、Tailwind の色として使える', () => {
  for (const [name, value] of Object.entries(TOKENS)) {
    assert.ok(css.includes(`--ds-${name}: ${value};`), `--ds-${name}`);
    assert.ok(css.includes(`--color-ds-${name}: var(--ds-${name});`), `--color-ds-${name}`);
  }
});

test('主色は全画面で基準の青（blue-50/600/700 を差し替え）', () => {
  assert.match(css, /--color-blue-600: var\(--ds-primary\);/);
  assert.match(css, /--color-blue-700: var\(--ds-primary-strong\);/);
  assert.match(css, /--color-blue-50: var\(--ds-primary-soft\);/);
});

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('文字と地の組み合わせは、明るさの差が 4.5:1 以上', () => {
  const t = TOKENS;
  const pairs = [
    [t.text, t.ground], [t.text, '#FFFFFF'], [t.sub, '#FFFFFF'], [t.sub, t.ground], [t.sub, t['line-soft']],
    ['#FFFFFF', t.primary], [t.primary, '#FFFFFF'], [t['primary-strong'], t['primary-soft']],
    [t.good, t['good-soft']], [t.caution, t['caution-soft']], [t.caution, t['caution-box']],
    [t.text, t['caution-box']], [t.sub, t['caution-box']],
    [t.problem, t['problem-soft']], [t.problem, '#FFFFFF'], [t.law, t['law-soft']], ['#FFFFFF', t.admin],
  ];
  for (const [fg, bg] of pairs) assert.ok(contrast(fg, bg) >= 4.5, `${fg} on ${bg}: ${contrast(fg, bg).toFixed(2)}`);
});
