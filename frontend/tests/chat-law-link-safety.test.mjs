import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// 2026-11-23 のチャット画面の分割で、法令リンクの描画は ChatMessageBubble に移った。
const source = readFileSync(new URL('../src/components/chat/ChatMessageBubble.tsx', import.meta.url), 'utf8');

test('chat message bubble never passes the raw law sourceUrl to a link', () => {
  const uses = [...source.matchAll(/doc\.lawCitation\??\.sourceUrl/gu)];
  const codeUses = uses.filter((use) => {
    const lineStart = source.lastIndexOf('\n', use.index) + 1;
    const line = source.slice(lineStart, source.indexOf('\n', use.index));
    return !/^\s*(\/\/|\*|\{\/\*)/u.test(line) && !line.includes('（lawCitation.sourceUrl）');
  });
  assert.ok(codeUses.length > 0);
  for (const use of codeUses) {
    const before = source.slice(Math.max(0, use.index - 20), use.index);
    assert.match(before, /safeExternalHref\($/u, `unvalidated use near offset ${use.index}`);
  }
});
