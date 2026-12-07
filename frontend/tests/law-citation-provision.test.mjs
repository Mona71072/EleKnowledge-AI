import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// 本文の法令名を条文で当てるには、呼び出し側が資料の条文（provisionReference）を渡す必要がある。
// 当て方そのものは citation-links.test.mjs が実物の関数で確かめる。ここは、渡し忘れに気づくための検査。
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('通常チャット: 法令の資料は、条文を付けて本文のリンクの相手に渡す', () => {
  const source = read('../src/components/chat/ChatMessageBubble.tsx');
  assert.match(source, /if \(doc\.lawCitation\) return \{[^}\n]*\bprovision: doc\.lawCitation\.provisionReference\b[^}\n]*\}/u);
});

test('先輩チャットの旧来の表示: 資料は、条文があれば付けて本文のリンクの相手に渡す', () => {
  const source = read('../src/components/knowledge/SenpaiLegacyLanes.tsx');
  assert.match(source, /href: researchSourceHref\(source, mode\), provision: source\.lawCitation\?\.provisionReference\b/u);
});
