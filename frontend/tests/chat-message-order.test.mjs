import test from 'node:test';
import assert from 'node:assert/strict';
import { sortMessagesByTime } from '../src/lib/chat-message-order.mjs';

test('F21: 履歴 API の ID 順（research- の行が後ろ）を時刻順に並べ直す', () => {
  const fromApi = [
    { id: 'msg_1', timestamp: '2026-11-13T15:10:18Z', role: 'user' },
    { id: 'msg_2', timestamp: '2026-11-13T15:12:58Z', role: 'user' },
    { id: 'research-b', timestamp: '2026-11-13T15:13:36Z', role: 'assistant' },
    { id: 'research-a', timestamp: '2026-11-13T15:10:38Z', role: 'assistant' },
  ];
  assert.deepEqual(sortMessagesByTime(fromApi).map((m) => m.id), ['msg_1', 'research-a', 'msg_2', 'research-b']);
});

test('時刻が無い・同じ行は元の順を保つ', () => {
  const rows = [{ id: 'a' }, { id: 'b', timestamp: 'x' }, { id: 'c', timestamp: '2026-01-01T00:00:00Z' }];
  assert.deepEqual(sortMessagesByTime(rows).map((m) => m.id), ['a', 'b', 'c']);
  assert.deepEqual(sortMessagesByTime(undefined), []);
});
