import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import axios from 'axios';
import {
  API_ERROR_REASONS,
  ApiRequestError,
  apiErrorKind,
  apiErrorMessage,
  axiosFailure,
  japaneseServerText,
  requestApiJson,
} from '../src/lib/api-error-message.mjs';
import {
  ANNOUNCEMENT_SCHEDULE_INVALID_MESSAGE,
  announcementActionErrorMessage,
  describeAnnouncementSaveFailure,
} from '../src/lib/announcement-save-error.mjs';

// 利用者に出してはいけない文字列（サーバー・Gateway・ブラウザーの英語、内部の語）
const FORBIDDEN_FRAGMENTS = [
  'Failed to', 'Request failed', 'Network Error', 'Exception', 'http', 'Forbidden', 'Admin privilege',
  'invalid timestamp', 'Too Many Requests', 'Endpoint request timed out', 'Internal server error',
  'An unexpected error occurred', 'Unauthorized', 'Unknown error', 'SyntaxError', 'is required', 'must be',
];

function assertUserFacing(text) {
  assert.equal(typeof text, 'string');
  assert.ok(/[぀-ヿ]/u.test(text), `${text} must be Japanese`);
  for (const fragment of FORBIDDEN_FRAGMENTS) assert.ok(!text.includes(fragment), `${text} must not include ${fragment}`);
}

// --- 原因の見分けと文 ---

test('API の失敗: 状態コードと本文から原因を決め、「原因ため、何ができなかったか。次の手」の文にする', () => {
  const cases = [
    [{ network: true }, 'network'],
    [{ status: 400, data: { error: 'ValidationError', message: "invalid timestamp: '2026-13-01'" } }, 'badRequest'],
    [{ status: 401, data: { message: 'Unauthorized' } }, 'unauthorized'],
    [{ status: 403, data: { error: 'Forbidden', message: 'Admin privilege required' } }, 'adminRequired'],
    [{ status: 403, data: { error: 'Forbidden', message: 'Admin privileges required' } }, 'adminRequired'],
    [{ status: 403, data: { message: 'Forbidden' } }, 'forbidden'],
    [{ status: 403, data: '<html>Forbidden</html>' }, 'forbidden'],
    [{ status: 404, data: { error: 'NotFound', message: 'Announcement not found' } }, 'notFound'],
    [{ status: 409, data: {} }, 'conflict'],
    [{ status: 429, data: { message: 'Too Many Requests' } }, 'rateLimited'],
    [{ status: 500, data: { error: 'InternalServerError', message: 'Failed to load announcements' } }, 'serverError'],
    [{ status: 502, data: { message: 'Internal server error' } }, 'serverError'],
    [{ status: 503, data: {} }, 'unavailable'],
    [{ status: 504, data: { message: 'Endpoint request timed out' } }, 'timeout'],
    [{ status: 418 }, 'unknown'],
    [{}, 'unknown'],
  ];
  for (const [failure, kind] of cases) {
    assert.equal(apiErrorKind(failure), kind, JSON.stringify(failure));
    const text = apiErrorMessage('お知らせを読み込めませんでした', failure);
    assertUserFacing(text);
    assert.ok(text.includes('お知らせを読み込めませんでした。'), text);
    assert.ok(text.endsWith(API_ERROR_REASONS[kind].next), text);
    // 状態コードの数字は出さない
    if (failure.status) assert.ok(!text.includes(String(failure.status)), text);
  }
  assert.equal(
    apiErrorMessage('お知らせを読み込めませんでした', { network: true }),
    '通信できなかったため、お知らせを読み込めませんでした。ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、ページを再読み込みしてください。',
  );
  for (const reason of Object.values(API_ERROR_REASONS)) assertUserFacing(reason.next);
});

test('API の失敗: サーバーの日本語の理由は、頼んだ時だけ 4xx に添え、英語・URL・401・5xx の文は添えない', () => {
  assert.equal(japaneseServerText({ error: '工事番号の形式が正しくありません' }), '工事番号の形式が正しくありません');
  assert.equal(japaneseServerText({ message: 'Invalid input' }), '');
  assert.equal(japaneseServerText({ message: '詳細は https://example.invalid を見てください' }), '');
  assert.equal(japaneseServerText({ message: 'あ'.repeat(201) }), '');
  assert.equal(japaneseServerText(null), '');
  assert.equal(
    apiErrorMessage('分析できませんでした', { status: 400, data: { error: '工事番号の形式が正しくありません' } }, { serverText: true }),
    '分析できませんでした。工事番号の形式が正しくありません。',
  );
  // 頼まなければ添えない
  assert.equal(
    apiErrorMessage('分析できませんでした', { status: 400, data: { error: '工事番号の形式が正しくありません' } }),
    `内容を受け付けられなかったため、分析できませんでした。${API_ERROR_REASONS.badRequest.next}`,
  );
  // 5xx・401 は、サーバーの文（例外の文が混ざることがある）を添えない
  for (const status of [401, 500]) {
    const text = apiErrorMessage('分析できませんでした', { status, data: { error: '内部エラー: 例外の文' } }, { serverText: true });
    assert.ok(!text.includes('例外の文'), text);
  }
});

test('axios の失敗: 応答が無ければ通信の失敗、あれば状態コードと本文を渡す', () => {
  const network = Object.assign(new axios.AxiosError('Network Error', 'ERR_NETWORK'), { request: {} });
  assert.deepEqual(axiosFailure(network), { network: true });
  const http = Object.assign(new axios.AxiosError('failed'), { response: { status: 504, data: { message: 'Endpoint request timed out' } } });
  assert.deepEqual(axiosFailure(http), { status: 504, data: { message: 'Endpoint request timed out' } });
  assert.deepEqual(axiosFailure(new TypeError('x')), { status: undefined });
  assert.deepEqual(axiosFailure(undefined), { status: undefined });
});

// --- fetch で JSON を取る ---

const ok = (status, body) => async () => ({ status, ok: status < 400, json: async () => { if (body === undefined) throw new SyntaxError('Unexpected token <'); return body; } });

test('requestApiJson: 失敗は ApiRequestError（日本語の文・状態コード・error の名前）で投げ、英語を出さない', async () => {
  const readToken = async () => ({ status: 'ok', token: 'synthetic-token' });
  const cases = [
    [ok(500, { error: 'InternalServerError', message: 'Failed to load metrics' }), 500, 'InternalServerError'],
    [ok(403, { error: 'Forbidden', message: 'Admin privilege required' }), 403, 'Forbidden'],
    [ok(502, undefined), 502, undefined],
    [async () => { throw new TypeError('Failed to fetch'); }, undefined, undefined],
  ];
  for (const [fetchImpl, status, errorName] of cases) {
    await assert.rejects(requestApiJson({ url: 'https://api.invalid/x', what: 'データを読み込めませんでした', readToken, fetchImpl }), (err) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.status, status);
      assert.equal(err.errorName, errorName);
      assertUserFacing(err.message);
      assert.ok(err.message.includes('データを読み込めませんでした'));
      return true;
    });
  }
  // 200 でも本文が壊れている時は、英語の SyntaxError を出さない
  await assert.rejects(requestApiJson({ url: 'https://api.invalid/x', what: 'データを読み込めませんでした', readToken, fetchImpl: ok(200, undefined) }), (err) => {
    assertUserFacing(err.message);
    return true;
  });
  assert.deepEqual(await requestApiJson({ url: 'https://api.invalid/x', what: 'x', readToken, fetchImpl: ok(200, { a: 1 }) }), { a: 1 });
});

test('requestApiJson: ログインの状態を確かめる通信が失敗した時は送らずに通信の失敗、ログインが無い時は認証の見出し無しで送る', async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => { calls += 1; return { status: 401, ok: false, json: async () => ({ message: 'Unauthorized', seen: init.headers }) }; };
  await assert.rejects(
    requestApiJson({ url: 'https://api.invalid/x', what: 'お知らせを読み込めませんでした', readToken: async () => ({ status: 'failed' }), fetchImpl }),
    (err) => err.message === apiErrorMessage('お知らせを読み込めませんでした', { network: true }),
  );
  assert.equal(calls, 0);
  let headers;
  await assert.rejects(
    requestApiJson({
      url: 'https://api.invalid/x', what: 'お知らせを読み込めませんでした', readToken: async () => ({ status: 'signedOut' }),
      fetchImpl: async (_url, init) => { headers = init.headers; return { status: 401, ok: false, json: async () => ({ message: 'Unauthorized' }) }; },
    }),
    (err) => err.message === apiErrorMessage('お知らせを読み込めませんでした', { status: 401 }),
  );
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers['Content-Type'], 'application/json');
});

test('requestApiJson: 呼ぶ側の describe が文を返した時はそれを使い、null なら既定の文にする', async () => {
  const readToken = async () => ({ status: 'ok', token: 't' });
  await assert.rejects(
    requestApiJson({ url: 'u', what: '保存できませんでした', readToken, fetchImpl: ok(400, { error: 'ValidationError', message: 'title is required' }), describe: describeAnnouncementSaveFailure }),
    (err) => err.message === '保存できませんでした。タイトルを入力してから、もう一度保存してください。',
  );
  await assert.rejects(
    requestApiJson({ url: 'u', what: '保存できませんでした', readToken, fetchImpl: ok(500, {}), describe: describeAnnouncementSaveFailure }),
    (err) => err.message === apiErrorMessage('保存できませんでした', { status: 500 }),
  );
});

// --- お知らせの保存の入力の誤り ---

test('お知らせの保存: write API の英語の検証の文を、入力値を出さずに日本語の固定の文にする', () => {
  const cases = [
    ['title is required', 'タイトルを入力'],
    ['title must be <= 200 chars', '200 文字以内'],
    ['body must be <= 20000 chars', '20,000 文字以内'],
    ['scheduled status requires publishAt', '公開する日時が必要'],
    ['scheduled publishAt must be in the future', '日時が過ぎています'],
    ['maintenance requires startAt and endAt', '開始と終了の日時が必要'],
    ['startAt must be before endAt', '開始を終了より前に'],
    ["invalid timestamp: '<script>synthetic</script>'", '日時の形式が正しくありません'],
    ['publishAt must be a valid ISO-8601 timestamp', '日時の形式が正しくありません'],
    ['startAt/endAt must be valid ISO-8601 timestamps', '日時の形式が正しくありません'],
    ['日時の形式が正しくありません。公開・開始・終了日時を確認してください。', '日時の形式が正しくありません'],
    ["type must be one of ['maintenance', 'notice', 'update']", 'ページを再読み込み'],
  ];
  for (const [message, expected] of cases) {
    const text = describeAnnouncementSaveFailure({ status: 400, data: { error: 'ValidationError', message } });
    assert.ok(text?.startsWith('保存できませんでした。'), message);
    assert.ok(text.includes(expected), `${message} → ${text}`);
    assert.ok(!text.includes('<script>'), text);
    assertUserFacing(text);
  }
  assert.equal(describeAnnouncementSaveFailure({ status: 400, data: { message: 'Invalid JSON body' } }), null);
  assert.equal(describeAnnouncementSaveFailure({ status: 500, data: { message: 'title is required' } }), null);
  assert.equal(describeAnnouncementSaveFailure({ status: 400, data: 'x' }), null);
});

test('お知らせの保存・表示終了・削除: API の失敗の文はそのまま、画面の中の例外は固定の文にする', () => {
  const apiError = new ApiRequestError('通信できなかったため、削除できませんでした。…', { status: undefined });
  assert.equal(announcementActionErrorMessage(apiError, '既定の文'), apiError.message);
  assert.equal(announcementActionErrorMessage(new Error('Invalid scheduleAt'), '既定の文'), ANNOUNCEMENT_SCHEDULE_INVALID_MESSAGE);
  assert.equal(announcementActionErrorMessage(new TypeError("Cannot read properties of undefined (reading 'x')"), '既定の文'), '既定の文');
  assert.equal(announcementActionErrorMessage(undefined, '既定の文'), '既定の文');
  assertUserFacing(ANNOUNCEMENT_SCHEDULE_INVALID_MESSAGE);
});

// --- お知らせ・メトリクス・失敗一覧の通信（実物の TS を読み込み、fetch とログインの状態だけを差し替える） ---

function loadLib(path, fetchImpl, tokenResult = { status: 'ok', token: 'synthetic-token' }) {
  const filename = new URL(path, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const localRequire = (name) => {
    if (name === './auth-helpers') return { readIdToken: async () => tokenResult };
    if (name === './api-error-message.mjs') {
      return { requestApiJson: (options) => requestApiJson({ ...options, fetchImpl }) };
    }
    if (name === './announcement-save-error.mjs') return { describeAnnouncementSaveFailure };
    throw new Error(`unexpected import ${name}`);
  };
  new Function('require', 'module', 'exports', 'process', outputText)(localRequire, compiled, compiled.exports, { env: {} });
  return compiled.exports;
}

test('お知らせ・管理画面の通信: 操作ごとの「何ができなかったか」を付け、サーバーの英語と Request failed を出さない', async () => {
  const fail500 = ok(500, { error: 'InternalServerError', message: 'Failed to load announcements' });
  const announcements = loadLib('../src/lib/announcements.ts', fail500);
  const metrics = loadLib('../src/lib/metrics.ts', ok(403, { error: 'Forbidden', message: 'Admin privilege required' }));
  const failures = loadLib('../src/lib/chat-failures.ts', async () => { throw new TypeError('Failed to fetch'); });
  const save400 = loadLib('../src/lib/announcements.ts', ok(400, { error: 'ValidationError', message: "invalid timestamp: '2026-99-99'" }));
  const cases = [
    [() => announcements.getAnnouncements(5), 'お知らせを読み込めませんでした'],
    [() => announcements.listAllAnnouncements(), 'お知らせの一覧を読み込めませんでした'],
    [() => announcements.listActiveAnnouncements(), 'いま表示中のお知らせを読み込めませんでした'],
    [() => announcements.endAnnouncementNow('a1'), '表示を終了できませんでした'],
    [() => announcements.deleteAnnouncement('a1'), '削除できませんでした'],
    [() => save400.createAnnouncement({ type: 'notice', title: 't', body: 'b', severity: 'info', status: 'draft' }), '日時の形式が正しくありません'],
    [() => save400.updateAnnouncement('a1', { title: 't' }), '日時の形式が正しくありません'],
    [() => metrics.getDashboard(14), '管理者のアカウントでログインし直してください'],
    [() => metrics.getCost(), '費用のデータを読み込めませんでした'],
    [() => failures.getChatFailures('all'), '通信できなかったため、失敗の一覧を読み込めませんでした'],
    [() => failures.getAdminSuggestions(30), '要望の一覧を読み込めませんでした'],
    [() => failures.updateTriage('s', 'm', { status: 'done' }), '対応の状況を保存できませんでした'],
    [() => failures.submitProductWish('要望', null), '要望を送れませんでした'],
  ];
  for (const [call, expected] of cases) {
    await assert.rejects(call(), (err) => {
      assert.ok(err.message.includes(expected), `${expected} → ${err.message}`);
      assertUserFacing(err.message);
      return true;
    });
  }
});

test('画面の表示: お知らせ・ダッシュボード・費用・お知らせの削除は、文に前置きを付け足さない（文が 2 重にならない）', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.doesNotMatch(read('../src/components/announcements/AnnouncementsSection.tsx'), /お知らせを読み込めませんでした：\{error\}/u);
  assert.doesNotMatch(read('../src/app/admin/dashboard/page.tsx'), /データを読み込めませんでした：\{error\}/u);
  assert.doesNotMatch(read('../src/app/admin/cost/page.tsx'), /データを読み込めませんでした：\{error\}/u);
  assert.doesNotMatch(read('../src/app/admin/announcements/page.tsx'), /削除できませんでした: \{deleteError\}/u);
  // 英語の既定（Request failed）を作るコードが残っていない
  for (const path of ['../src/lib/announcements.ts', '../src/lib/metrics.ts', '../src/lib/chat-failures.ts', '../src/lib/documents.ts']) {
    assert.doesNotMatch(read(path), /Request failed|文書を開けませんでした \(/u, path);
  }
});

test('トラブルシュート: サーバーの文をそのまま出さず、共通の文（4xx の日本語の理由だけ添える）にする', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const path of ['../src/app/troubleshooting/page.tsx', '../src/app/troubleshooting/history/page.tsx']) {
    const text = read(path);
    assert.doesNotMatch(text, /err\.response\?\.data\?\.(error|message) \|\|/u, path);
    assert.match(text, /apiErrorMessage\('[^']+', axiosFailure\(err\), \{ serverText: true \}\)/u, path);
  }
});
