import test from 'node:test';
import assert from 'node:assert/strict';
import {
  announcementDate,
  announcementSeverityMeta,
  announcementStatusMeta,
  announcementTypeMeta,
  loadReadAnnouncementIds,
  markAnnouncementRead,
} from '../src/lib/announcement-display.mjs';
import { sortActiveAnnouncements } from '../src/lib/announcement-list.mjs';

function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

test('未知のお知らせ区分には中立の表示を使い、継承名と文字列以外の値も扱う', () => {
  const now = new Date('2026-11-26T03:00:00Z');
  const earlier = '2026-11-25T03:00:00Z';
  for (const value of ['new-value', 'constructor', '__proto__', 'toString', null, {}, ['critical']]) {
    assert.equal(announcementTypeMeta(value).label, '種別不明');
    assert.equal(announcementSeverityMeta(value).label, '重要度不明');
    assert.match(announcementSeverityMeta(value).bannerClassName, /gray/);
    assert.equal(announcementStatusMeta(value, earlier, now).label, '状態不明');
  }
  assert.equal(announcementStatusMeta('ended', undefined, now).label, '状態不明');
});

test('既存のお知らせ区分と表示終了の条件を保つ', () => {
  for (const [type, label] of [['update', 'アップデート'], ['maintenance', 'メンテナンス'], ['notice', 'お知らせ']]) {
    assert.equal(announcementTypeMeta(type).label, label);
  }
  for (const [severity, label] of [['info', '情報'], ['warning', '注意'], ['critical', '重要']]) {
    assert.equal(announcementSeverityMeta(severity).label, label);
  }
  const now = new Date('2026-11-26T03:00:00Z');
  const earlier = '2026-11-25T03:00:00Z';
  assert.equal(announcementStatusMeta('published', undefined, now).label, '公開');
  assert.equal(announcementStatusMeta('scheduled', now.toISOString(), now).label, '予約');
  assert.equal(announcementStatusMeta('draft', earlier, now).label, '下書き');
  assert.equal(announcementStatusMeta('published', earlier, now).label, '終了');
  assert.equal(announcementStatusMeta('scheduled', earlier, now).label, '終了');
});

test('表示中のお知らせは未知の重要度でも開け、既知の重要度順を保つ', () => {
  const unranked = JSON.parse('{"severity":{"toString":null,"valueOf":null},"publishAt":"2026-11-26T03:00:00Z"}');
  const other = { severity: 'constructor', publishAt: '2026-11-25T03:00:00Z' };
  const warning = { severity: 'warning', publishAt: '2026-11-24T03:00:00Z' };
  const critical = { severity: 'critical', publishAt: '2026-11-23T03:00:00Z' };
  assert.deepEqual(sortActiveAnnouncements([warning, other, critical, unranked]), [critical, warning, unranked, other]);
});

test('投稿日は日本時間の日付だけを表示し、日付境界を扱う', () => {
  assert.equal(announcementDate('2026-10-14T15:01:00Z'), '2026/10/15');
  assert.equal(announcementDate('2026-10-14T14:59:00Z'), '2026/10/14');
  assert.equal(announcementDate('invalid'), '日付不明');
});

test('開いた1件だけ既読にして再読み込み後も保持する', () => {
  const storage = memoryStorage();
  assert.deepEqual(loadReadAnnouncementIds('user-a', storage), []);
  assert.deepEqual(markAnnouncementRead('user-a', 'one', [], storage), ['one']);
  assert.deepEqual(loadReadAnnouncementIds('user-a', storage), ['one']);
  assert.equal(loadReadAnnouncementIds('user-a', storage).includes('two'), false);
  assert.deepEqual(loadReadAnnouncementIds('user-b', storage), []);
});

test('他タブの既読も保持し、同じ項目の再閲覧は重複しない', () => {
  const storage = memoryStorage();
  markAnnouncementRead('user', 'one', [], storage);
  assert.deepEqual(markAnnouncementRead('user', 'two', [], storage), ['one', 'two']);
  assert.deepEqual(markAnnouncementRead('user', 'one', [], storage), ['one', 'two']);
});

test('不正な保存値を無視し、有効なIDだけを読み込む', () => {
  const storage = memoryStorage();
  for (const value of ['invalid', '{}', 'null', '42']) {
    storage.setItem('user', value);
    assert.deepEqual(loadReadAnnouncementIds('user', storage), []);
  }
  storage.setItem('user', '["one", "one", null, 1, ""]');
  assert.deepEqual(loadReadAnnouncementIds('user', storage), ['one']);
});

test('ストレージが使えなくても閲覧中の既読は更新できる', () => {
  const storage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); } };
  assert.deepEqual(loadReadAnnouncementIds('user', storage), []);
  assert.deepEqual(markAnnouncementRead('user', 'two', ['one'], storage), ['one', 'two']);
});
