import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  INCOMPLETE_LEAD,
  incompleteDetails,
  showWishesEmptyMessage,
} from '../src/lib/admin-list-notices.mjs';

const PAGE = readFileSync(
  fileURLToPath(new URL('../src/app/admin/failures/page.tsx', import.meta.url)),
  'utf8',
);

test('要望の欄: 途中までしか読めていない時は「まだ投稿はありません」を出さない', () => {
  assert.equal(showWishesEmptyMessage({ count: 0, incomplete: true, error: null }), false);
  assert.equal(showWishesEmptyMessage({ count: 0, incomplete: false, error: '失敗' }), false);
  assert.equal(showWishesEmptyMessage({ count: 2, incomplete: false, error: null }), false);
  assert.equal(showWishesEmptyMessage({ count: 0, incomplete: false, error: null }), true);
});

test('打ち切りの詳しい説明は API の note を使い、incomplete の応答だけを重複なしで並べる', () => {
  const partial = '読み取り行数の上限（2500 行）に達したため…2026-09-30 は途中で読むのを止め…';
  assert.deepEqual(
    incompleteDetails([
      { incomplete: true, note: partial },
      { incomplete: true, note: partial },
      { incomplete: false, note: 'hot window' },
      null,
    ]),
    [partial],
  );
  assert.deepEqual(incompleteDetails([{ incomplete: true, note: '' }]), []);
});

test('画面の固定の文は前置きだけ（どこが欠けるかは API の note に任せる）', () => {
  assert.equal(INCOMPLETE_LEAD, '読み取り行数の上限に達したため、読み残しがある可能性があります。');
  // 1 日だけで上限を超える時に事実と合わない案内を、画面に固定で持たない
  assert.ok(!PAGE.includes('期間を短くすると全部を表示できます'));
  assert.ok(!PAGE.includes('欠けているのは期間の古い側です'));
  // 要望の「まだ投稿はありません」は showWishesEmptyMessage を通した時だけ出す
  const emptyAt = PAGE.indexOf('まだ投稿はありません');
  const guardAt = PAGE.lastIndexOf('showWishesEmptyMessage(', emptyAt);
  assert.ok(emptyAt > 0 && guardAt > 0 && emptyAt - guardAt < 300);
  assert.ok(PAGE.includes('setWishesIncomplete(Boolean(wishRes.incomplete))'));
});
