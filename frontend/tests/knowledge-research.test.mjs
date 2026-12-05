import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import * as researchClient from '../src/lib/knowledge-research.mjs';

import {
  buildResearchNote,
  queryKnowledgeSource,
  researchSourceHref,
} from '../src/lib/knowledge-research.mjs';

const BASE = 'https://api.example.test/dev';
const TOKEN = 'test-id-token';

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function normalPayload(overrides = {}) {
  return {
    sessionId: 'session_normal_1',
    userMessageId: 'user_1',
    aiMessageId: 'assistant_1',
    responseType: 'pages',
    content: '対象条件を確認してください。',
    clarifyQuestions: [],
    pageCandidates: [
      {
        documentName: '施工要領.pdf',
        sourceUri: 's3://technical-kb/docs/install.pdf',
        pageNumber: 12,
        relevance: 0.86,
        snippet: '固定状態を確認する。',
      },
    ],
    sourceDocuments: [
      {
        documentName: '施工要領.pdf',
        sourceUri: 's3://technical-kb/docs/install.pdf',
        category: 'C資料',
        pageNumber: 12,
      },
    ],
    ...overrides,
  };
}

function lawPayload(overrides = {}) {
  const citation = {
    lawId: '347M50002000032',
    lawTitle: '労働安全衛生規則',
    lawNumber: '昭和四十七年労働省令第三十二号',
    effectiveDate: '2025-04-01',
    provisionType: 'main',
    provisionReference: '第518条',
    sourceUrl: 'https://laws.e-gov.go.jp/law/347M50002000032',
  };
  return normalPayload({
    sessionId: 'session_law_1',
    sourceDocuments: [{ documentName: '労働安全衛生規則', sourceUri: citation.sourceUrl, lawCitation: citation }],
    pageCandidates: [],
    ...overrides,
  });
}

function knowhowPayload(overrides = {}) {
  return {
    status: 'matched',
    indexVersion: `sha256:${'a'.repeat(64)}`,
    matches: [{
      knowledgeId: 'KH-1001',
      cardVersion: 2,
      sha256: 'b'.repeat(64),
      title: '制御盤交換時の確認',
      status: 'draft',
      usage: 'navigation_only',
      body: '停電範囲と復電手順を確認する。',
      searchTerms: ['制御盤', '交換'],
      sourceRefs: [{ ref_type: 'lists_item', list_item_id: 'LIST-88', source_id: 'SRC-1001' }],
      modelScope: { model_abbreviations: ['A1'], excludes: ['A1R'] },
    }],
    searchTerms: ['技術KB確認語'],
    ...overrides,
  };
}

function normalPayloadWithKnowhow(knowhow) {
  return normalPayload({ knowhow });
}

test('accepts canonical empty scope arrays from the private Markdown index', async () => {
  const knowhow = knowhowPayload();
  knowhow.matches[0].modelScope = { excludes: [], model_abbreviations: [] };
  const answer = await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '合成された検索', includeKnowhow: true,
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhow)),
  });
  assert.deepEqual(answer.knowhow.matches[0].modelScope.excludes, []);
});

test('accepts scope verification marks returned from the private Markdown index', async () => {
  const knowhow = knowhowWithVerifiedScope();
  const answer = await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '合成された検索', includeKnowhow: true,
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhow)),
  });
  assert.equal(answer.knowhow.matches[0].modelScope.scope_status, 'verified');
  assert.equal(answer.knowhow.matches[0].modelScope.scope_verified_at, '2026-10-20');
});

function knowhowWithVerifiedScope() {
  const knowhow = knowhowPayload();
  knowhow.matches[0].modelScope = { product_lines: ['AXIEZ'], scope_status: 'verified', scope_verified_by: 'reviewer', scope_verified_at: '2026-10-20' };
  return knowhow;
}

function fetchOk(payload, onRequest = () => {}) {
  return async (url, init) => {
    onRequest(url, init);
    return response(payload);
  };
}

test('posts only the explicit query, mode, and empty filters with the Cognito ID token', async () => {
  let request;
  const answer = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(normalPayload(), (url, init) => { request = { url, init }; }),
    mode: 'normal',
    query: '非常停止後の固定状態を確認したい',
  });

  assert.equal(request.url, `${BASE}/rag/query`);
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(request.init.body), {
    query: '非常停止後の固定状態を確認したい',
    mode: 'normal',
    filters: {},
  });
  assert.equal(answer.mode, 'normal');
  assert.equal(answer.query, '非常停止後の固定状態を確認したい');
  assert.equal(answer.content, '対象条件を確認してください。');
  assert.equal(answer.responseType, 'pages');
  assert.equal(answer.sessionId, 'session_normal_1');
  assert.equal(answer.messageId, 'assistant_1');
  assert.equal(typeof answer.receivedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(answer.receivedAt)), false);
  assert.equal(answer.responseTimestamp, undefined);
  assert.equal(answer.sourceDocuments[0].sourceUri, 's3://technical-kb/docs/install.pdf');
});

test('sends paired Senpai history UUIDs only when supplied and requires the response to echo them', async () => {
  const conversationId = '10000000-0000-4000-8000-000000000001';
  const turnId = '20000000-0000-4000-8000-000000000001';
  let body;
  const payload = { ...normalPayload(), senpaiConversationId: conversationId, senpaiTurnId: turnId };
  const answer = await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '先輩相談',
    senpaiConversationId: conversationId, senpaiTurnId: turnId,
    fetchImpl: fetchOk(payload, (_url, init) => { body = JSON.parse(init.body); }),
  });
  assert.equal(body.senpaiConversationId, conversationId);
  assert.equal(body.senpaiTurnId, turnId);
  assert.equal(answer.senpaiConversationId, conversationId);
  assert.equal(answer.senpaiTurnId, turnId);
  for (const overrides of [
    { senpaiConversationId: conversationId },
    { senpaiTurnId: turnId },
    { senpaiConversationId: 'bad', senpaiTurnId: turnId },
    { senpaiConversationId: conversationId, senpaiTurnId: 'bad' },
  ]) {
    await assert.rejects(queryKnowledgeSource({
      baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'invalid', ...overrides,
      fetchImpl: fetchOk(payload),
    }), (error) => error.code === 'validation');
  }
  await assert.rejects(queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '先輩相談',
    senpaiConversationId: conversationId, senpaiTurnId: turnId,
    fetchImpl: fetchOk(normalPayload()),
  }), (error) => error.code === 'invalid_response');
});

test('preserves ordinary request bodies and opts into server-indexed Markdown only when explicitly requested', async () => {
  const bodies = [];
  await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '既存検索',
    fetchImpl: fetchOk(normalPayload(), (_url, init) => bodies.push(JSON.parse(init.body))),
  });
  await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '明示的なfalse', includeKnowhow: false,
    fetchImpl: fetchOk(normalPayload(), (_url, init) => bodies.push(JSON.parse(init.body))),
  });
  const answer = await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '先輩相談', includeKnowhow: true,
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhowPayload()), (_url, init) => bodies.push(JSON.parse(init.body))),
  });

  assert.deepEqual(bodies[0], { query: '既存検索', mode: 'normal', filters: {} });
  assert.deepEqual(bodies[1], { query: '明示的なfalse', mode: 'normal', filters: {} });
  assert.deepEqual(bodies[2], { query: '先輩相談', mode: 'normal', filters: {}, includeKnowhow: true });
  assert.equal(answer.knowhow.indexVersion, `sha256:${'a'.repeat(64)}`);
  assert.equal(answer.knowhow.matches[0].knowledgeId, 'KH-1001');
  assert.equal(answer.knowhow.matches[0].cardVersion, 2);
  assert.equal(answer.knowhow.matches[0].status, 'draft');
  assert.equal(answer.knowhow.matches[0].usage, 'navigation_only');
  assert.deepEqual(answer.knowhow.matches[0].searchTerms, ['制御盤', '交換']);
  assert.deepEqual(answer.knowhow.searchTerms, ['技術KB確認語']);
});

test('rejects nonboolean knowhow opt-in and law-mode opt-in before authentication or fetch', async () => {
  let calls = 0;
  const common = {
    baseUrl: BASE, getToken: async () => { calls += 1; return TOKEN; },
    fetchImpl: async () => { calls += 1; return response(normalPayload()); },
    query: 'question',
  };
  for (const includeKnowhow of ['true', 1, null]) {
    await assert.rejects(queryKnowledgeSource({ ...common, mode: 'normal', includeKnowhow }), (error) => error.code === 'validation');
  }
  await assert.rejects(queryKnowledgeSource({ ...common, mode: 'law', includeKnowhow: true }), (error) => error.code === 'validation');
  assert.equal(calls, 0);
});

test('requires a well-formed Markdown index response when opted in and keeps not-found distinct', async () => {
  const invalidPayloads = [
    normalPayload(),
    normalPayloadWithKnowhow(null),
    normalPayloadWithKnowhow(knowhowPayload({ indexVersion: 'bad' })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], knowledgeId: 'KH <script>' }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], sourceRefs: [{ ref_type: 'lists_item', list_item_id: 'L-1', url: 'https://example.invalid' }] }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], modelScope: { undocumented_scope: ['M1'] } }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: Array.from({ length: 4 }, (_, index) => ({ ...knowhowPayload().matches[0], knowledgeId: `KH-${index}` })) })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], sha256: 'x'.repeat(64) }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], body: 'x'.repeat(16_001) }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], status: 'published' }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [{ ...knowhowPayload().matches[0], usage: 'answer_authority' }] })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [knowhowPayload().matches[0], knowhowPayload().matches[0]] })),
    normalPayloadWithKnowhow(knowhowPayload({ status: 'not_found' })),
    normalPayloadWithKnowhow(knowhowPayload({ matches: [] })),
  ];
  for (const payload of invalidPayloads) {
    await assert.rejects(queryKnowledgeSource({
      baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'question', includeKnowhow: true,
      fetchImpl: fetchOk(payload),
    }), (error) => error.code === 'invalid_response');
  }

  const valid = await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'question', includeKnowhow: true,
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhowPayload({ status: 'not_found', matches: [] }))),
  });
  assert.deepEqual(valid.knowhow.matches, []);
  assert.equal(valid.knowhow.status, 'not_found');
});

test('does not accept unsolicited privileged Markdown payloads and reports an unconfigured index clearly', async () => {
  await assert.rejects(queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'ordinary query',
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhowPayload())),
  }), (error) => error.code === 'invalid_response');

  await assert.rejects(queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'question', includeKnowhow: true,
    fetchImpl: async () => response({ message: 'private internal details' }, 503),
  }), (error) => {
    assert.equal(error.code, 'unavailable');
    assert.equal(error.message, 'ノウハウMarkdownの検索準備ができていません。管理者が取込設定を確認してください。');
    assert.equal(error.retryable, false);
    return true;
  });
});

test('tells a generation timeout (503 GenerationTimeout) apart from an unprepared knowhow index', async () => {
  const notReady = 'ノウハウMarkdownの検索準備ができていません。管理者が取込設定を確認してください。';
  const timeoutMessage = '回答の作成に時間がかかりすぎたため、中断しました。少し待ってから、もう一度お試しください。';
  const query = (body, includeKnowhow, json) => queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: 'question',
    ...(includeKnowhow ? { includeKnowhow: true } : {}),
    fetchImpl: async () => (json ? { ok: false, status: 503, json } : response(body, 503)),
  });

  for (const includeKnowhow of [true, false]) {
    await assert.rejects(query({ error: 'GenerationTimeout', message: 'server text', requestId: 'r' }, includeKnowhow), (error) => {
      assert.equal(error.code, 'timeout');
      assert.equal(error.message, timeoutMessage);
      assert.equal(error.retryable, true);
      return true;
    });
  }
  await assert.rejects(query({ error: 'KnowledgeUnavailable', message: 'x' }, true),
    (error) => error.code === 'unavailable' && error.message === notReady && error.retryable === false);
  await assert.rejects(query(undefined, true, async () => { throw new SyntaxError('not json'); }),
    (error) => error.code === 'unavailable' && error.message === notReady);
  await assert.rejects(query({ error: 'InternalServerError' }, true),
    (error) => error.code === 'server' && error.retryable === false);
  await assert.rejects(query({ error: 'KnowledgeUnavailable' }, false), (error) => error.code === 'server');
});

test('continues only the requested mode session and rejects invalid or mismatched session identifiers', async () => {
  const requests = [];
  const continuation = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(normalPayload({ sessionId: 'session_normal_1' }), (_url, init) => requests.push(JSON.parse(init.body))),
    mode: 'normal',
    query: '続きの質問',
    sessionId: 'session_normal_1',
  });
  assert.deepEqual(requests[0], {
    query: '続きの質問', mode: 'normal', filters: {}, sessionId: 'session_normal_1',
  });
  assert.equal(continuation.sessionId, 'session_normal_1');

  const invalidIds = ['', ' ', 'x'.repeat(129), 'bad\nvalue', 'bad\u0000value'];
  for (const sessionId of invalidIds) {
    await assert.rejects(queryKnowledgeSource({
      baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: fetchOk(normalPayload()),
      mode: 'normal', query: 'continued', sessionId,
    }), (error) => error.code === 'validation');
  }
  await assert.rejects(queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(normalPayload({ sessionId: 'another-session' })),
    mode: 'normal', query: 'continued', sessionId: 'session_normal_1',
  }), (error) => error.code === 'invalid_response');
});

test('preserves a valid API answer timestamp and generates a separate client receive timestamp', async () => {
  const responseTimestamp = '2026-10-20T03:04:05.000Z';
  const before = Date.now();
  const answer = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(normalPayload({ timestamp: responseTimestamp, sessionId: 'session_[original]', aiMessageId: 'message_#1' })),
    mode: 'normal',
    query: '  回答時刻も確認  ',
  });
  const after = Date.now();

  assert.equal(answer.responseTimestamp, responseTimestamp);
  assert.ok(Date.parse(answer.receivedAt) >= before && Date.parse(answer.receivedAt) <= after);
  assert.equal(answer.sessionId, 'session_[original]');
  assert.equal(answer.messageId, 'message_#1');
  const note = buildResearchNote(answer);
  assert.match(note, /normal/);
  assert.match(note, /回答時刻も確認/);
  assert.match(note, new RegExp(responseTimestamp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(note, new RegExp(answer.receivedAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(note, /session\\_\\\[original\\\]/);
  assert.match(note, /message\\_\\#1/);
  assert.match(note, /AI回答の追跡情報。資料の改訂版・承認情報ではない/);
});

test('keeps client receive time when the API answer timestamp is absent or invalid without inventing one', async () => {
  for (const timestamp of [undefined, 'not-an-iso-date']) {
    const payload = normalPayload();
    if (timestamp !== undefined) payload.timestamp = timestamp;
    const answer = await queryKnowledgeSource({
      baseUrl: BASE,
      getToken: async () => TOKEN,
      fetchImpl: fetchOk(payload),
      mode: 'normal',
      query: 'timestamp omitted',
    });
    assert.equal(Number.isNaN(Date.parse(answer.receivedAt)), false);
    assert.equal(answer.responseTimestamp, undefined);
    const note = buildResearchNote(answer);
    assert.match(note, /受信日時/);
    assert.doesNotMatch(note, /回答日時|不明|unknown/i);
  }
});

test('law mode is isolated in the request and normalizes the assistant message ID fallback', async () => {
  let body;
  const answer = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(lawPayload({ aiMessageId: undefined, messageId: 'assistant_law_2' }), (_url, init) => { body = JSON.parse(init.body); }),
    mode: 'law',
    query: '作業床の端部に必要な措置',
  });

  assert.deepEqual(body, { query: '作業床の端部に必要な措置', mode: 'law', filters: {} });
  assert.equal(answer.mode, 'law');
  assert.equal(answer.sessionId, 'session_law_1');
  assert.equal(answer.messageId, 'assistant_law_2');
  assert.equal(answer.sourceDocuments[0].lawCitation.effectiveDate, '2025-04-01');
});

test('validates blank, oversized, unsupported-mode, and malformed endpoint inputs before network access', async () => {
  let calls = 0;
  const common = { baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => { calls += 1; return response(normalPayload()); } };
  for (const options of [
    { mode: 'normal', query: '  \n  ' },
    { mode: 'normal', query: 'x'.repeat(2001) },
    { mode: 'spec', query: 'question' },
    { mode: 'normal', query: 'question', baseUrl: 'http://api.example.test' },
    { mode: 'normal', query: 'question', baseUrl: 'https://user:secret@api.example.test' },
    { mode: 'normal', query: 'question', baseUrl: 'https://api.example.test/path?token=secret' },
  ]) {
    await assert.rejects(queryKnowledgeSource({ ...common, ...options }), (error) => error.code === 'validation' || error.code === 'config');
  }
  assert.equal(calls, 0);
});

test('rejects missing or malformed client configuration, non-text questions, and already-aborted work', async () => {
  const base = { getToken: async () => TOKEN, fetchImpl: fetchOk(normalPayload()), mode: 'normal', query: 'question' };
  for (const options of [
    { ...base, baseUrl: '' },
    { ...base, baseUrl: 'not a URL' },
    { ...base, baseUrl: 'https://api.example.test', getToken: null },
    { ...base, baseUrl: 'https://api.example.test', fetchImpl: null },
    { ...base, baseUrl: 'https://api.example.test', timeoutMs: 0 },
    { ...base, baseUrl: 'https://api.example.test', query: 42 },
  ]) {
    await assert.rejects(queryKnowledgeSource(options), (error) => ['config', 'validation'].includes(error.code));
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    queryKnowledgeSource({ ...base, baseUrl: 'https://api.example.test', signal: controller.signal }),
    (error) => error.code === 'cancelled',
  );
});

test('allows explicit loopback HTTP endpoints for local development only', async () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    await queryKnowledgeSource({
      baseUrl: 'http://127.0.0.1:3198/dev',
      getToken: async () => TOKEN,
      fetchImpl: fetchOk(normalPayload()),
      mode: 'normal',
      query: 'local test',
    });
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test('rejects loopback HTTP in production before requesting a token or sending a request', async () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let calls = 0;
  try {
    await assert.rejects(
      queryKnowledgeSource({
        baseUrl: 'http://localhost:3198/dev',
        getToken: async () => { calls += 1; return TOKEN; },
        fetchImpl: async () => { calls += 1; return response(normalPayload()); },
        mode: 'normal',
        query: 'production must reject loopback HTTP',
      }),
      (error) => error.code === 'config',
    );
    assert.equal(calls, 0);
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test('maps missing token, HTTP failures, network failures, and malformed response to safe Japanese errors', async () => {
  const cases = [
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => '', fetchImpl: fetchOk(normalPayload()), mode: 'normal', query: 'question' }), 'auth'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => response({ message: 'secret server traceback' }, 403), mode: 'law', query: 'question' }), 'unavailable'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => { throw new Error('secret network detail'); }, mode: 'normal', query: 'question' }), 'server'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: fetchOk({ ...normalPayload(), content: 9 }), mode: 'normal', query: 'question' }), 'invalid_response'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => { throw new Error('secret auth detail'); }, fetchImpl: fetchOk(normalPayload()), mode: 'normal', query: 'question' }), 'auth'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => response({}, 500), mode: 'normal', query: 'question' }), 'server'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => response({}, 404), mode: 'normal', query: 'question' }), 'unavailable'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => response({}, 401), mode: 'normal', query: 'question' }), 'auth'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }), mode: 'normal', query: 'question' }), 'invalid_response'],
    [() => queryKnowledgeSource({ baseUrl: BASE, getToken: async () => TOKEN, fetchImpl: async () => null, mode: 'normal', query: 'question' }), 'invalid_response'],
  ];

  for (const [run, code] of cases) {
    await assert.rejects(run(), (error) => {
      assert.equal(error.code, code);
      assert.match(error.message, /[ぁ-んァ-ヶ一-龠]/u);
      assert.doesNotMatch(error.message, /secret|traceback|network detail/i);
      return true;
    });
  }
});

test('bounds token acquisition and fetch with one timeout and cleans up a caller abort', async () => {
  await assert.rejects(
    queryKnowledgeSource({
      baseUrl: BASE,
      getToken: () => new Promise(() => {}),
      fetchImpl: fetchOk(normalPayload()),
      mode: 'normal',
      query: 'question',
      timeoutMs: 10,
    }),
    (error) => error.code === 'timeout',
  );

  const controller = new AbortController();
  const pending = queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    mode: 'normal',
    query: 'question',
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'cancelled');
});

test('maps S3 and legacy signed S3 sources to authenticated document relay and rejects unsafe links', () => {
  assert.equal(
    researchSourceHref({ sourceUri: 's3://technical-kb/docs/install manual.pdf', pageNumber: 12 }, 'normal'),
    `/doc?uri=${encodeURIComponent('s3://technical-kb/docs/install manual.pdf')}#page=12`,
  );
  assert.equal(
    researchSourceHref({ sourceUri: 'https://technical-kb.s3.ap-northeast-1.amazonaws.com/docs/install.pdf?X-Amz-Signature=secret' }, 'normal'),
    `/doc?uri=${encodeURIComponent('s3://technical-kb/docs/install.pdf')}`,
  );
  assert.equal(researchSourceHref({ sourceUri: 'javascript:alert(1)' }, 'normal'), undefined);
  assert.equal(researchSourceHref({ sourceUri: 'https://attacker.example.test/doc.pdf' }, 'normal'), undefined);
  assert.equal(researchSourceHref({ sourceUri: 's3://bad bucket/secret?x=y' }, 'normal'), undefined);
  assert.equal(researchSourceHref({ sourceUri: 'https://s3.ap-northeast-1.amazonaws.com/technical-kb/docs/install.pdf?X-Amz-Signature=secret' }, 'normal'), `/doc?uri=${encodeURIComponent('s3://technical-kb/docs/install.pdf')}`);
  assert.equal(researchSourceHref({ sourceUri: 'https://technical-kb.s3.amazonaws.com/docs/install.pdf' }, 'normal'), `/doc?uri=${encodeURIComponent('s3://technical-kb/docs/install.pdf')}`);
  assert.equal(researchSourceHref({ sourceUri: 's3://technical-kb/docs/install.pdf', pageNumber: -1 }, 'normal'), `/doc?uri=${encodeURIComponent('s3://technical-kb/docs/install.pdf')}`);
  assert.equal(researchSourceHref({ sourceUri: 's3://technical-kb/docs/install.pdf' }, 'unexpected'), undefined);
  assert.equal(researchSourceHref(null, 'normal'), undefined);
});

test('only accepts verified e-Gov law citations and keeps API-provided legal dates and references', () => {
  const valid = lawPayload().sourceDocuments[0];
  assert.equal(researchSourceHref(valid, 'law'), valid.lawCitation.sourceUrl);
  assert.equal(researchSourceHref({ ...valid, lawCitation: { ...valid.lawCitation, sourceUrl: 'https://evil.example.test/law/347M50002000032' } }, 'law'), undefined);
  assert.equal(researchSourceHref({ ...valid, lawCitation: { ...valid.lawCitation, effectiveDate: '2025-02-30' } }, 'law'), undefined);
  assert.equal(researchSourceHref({ ...valid, lawCitation: { ...valid.lawCitation, sourceUrl: 'https://laws.e-gov.go.jp.evil.test/law/347M50002000032' } }, 'law'), undefined);
  assert.equal(researchSourceHref({ ...valid, lawCitation: { ...valid.lawCitation, sourceUrl: 'javascript:alert(1)' } }, 'law'), undefined);
  assert.equal(researchSourceHref({ sourceUri: valid.lawCitation.sourceUrl }, 'law'), undefined);
  assert.equal(researchSourceHref(valid, 'unexpected'), undefined);
});

test('preserves an API-provided e-Gov enforcement-version path and article anchor', async () => {
  const lawId = '347M50002000032';
  const versionedUrl = `https://laws.e-gov.go.jp/law/${lawId}/20240401_506M60000002012#Mp-At_518`;
  const payload = lawPayload({
    sourceDocuments: [{
      documentName: '労働安全衛生規則 第518条',
      sourceUri: versionedUrl,
      lawCitation: { ...lawPayload().sourceDocuments[0].lawCitation, sourceUrl: versionedUrl },
    }],
  });
  const answer = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(payload),
    mode: 'law',
    query: '作業床の端部',
  });

  assert.equal(answer.sourceDocuments[0].lawCitation.sourceUrl, versionedUrl);
  assert.equal(researchSourceHref(answer.sourceDocuments[0], 'law'), versionedUrl);
  assert.match(buildResearchNote(answer), new RegExp(versionedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  for (const sourceUrl of [
    `https://attacker.example.test/law/${lawId}/20240401_506M60000002012#Mp-At_518`,
    `https://laws.e-gov.go.jp/law/999M99999999999/20240401_506M60000002012#Mp-At_518`,
    `https://user:secret@laws.e-gov.go.jp/law/${lawId}/20240401_506M60000002012#Mp-At_518`,
    `https://laws.e-gov.go.jp/law/${lawId}/20240401_506M60000002012?token=secret#Mp-At_518`,
  ]) {
    assert.equal(researchSourceHref({ lawCitation: { ...lawPayload().sourceDocuments[0].lawCitation, sourceUrl } }, 'law'), undefined);
  }
});

test('rejects research notes when no source is valid for the answer mode', () => {
  const citationOnly = lawPayload().sourceDocuments[0].lawCitation;
  const base = { query: 'question', responseType: 'pages', content: 'answer', sessionId: 'session_1', messageId: 'message_1', pageCandidates: [], clarifyQuestions: [] };
  const unusableSources = [
    { ...base, mode: 'normal', sourceDocuments: [{ documentName: '法令URLだけ', lawCitation: citationOnly }] },
    { ...base, mode: 'law', sourceDocuments: [{ documentName: 'S3 URIだけ', sourceUri: 's3://technical-kb/docs/manual.pdf' }] },
    { ...base, mode: 'law', sourceDocuments: [{ documentName: '壊れた法令出典', sourceUri: 'https://attacker.example.test/law/x', lawCitation: { ...citationOnly, sourceUrl: 'https://attacker.example.test/law/347M50002000032' } }] },
  ];
  for (const answer of unusableSources) {
    assert.throws(() => buildResearchNote(answer), (error) => error.code === 'validation');
  }
});

test('strips signed source URLs from normalized results and keeps a deterministic labeled research note', async () => {
  const signed = 'https://technical-kb.s3.ap-northeast-1.amazonaws.com/docs/a.pdf?X-Amz-Signature=must-not-leak';
  const answer = await queryKnowledgeSource({
    baseUrl: BASE,
    getToken: async () => TOKEN,
    fetchImpl: fetchOk(normalPayload({ sourceDocuments: [{ documentName: 'a.pdf', sourceUri: signed }] })),
    mode: 'normal',
    query: '確認条件は何か',
  });
  assert.equal(answer.sourceDocuments[0].sourceUri, 's3://technical-kb/docs/a.pdf');
  assert.doesNotMatch(JSON.stringify(answer), /X-Amz-Signature|must-not-leak/);

  const note = buildResearchNote(answer);
  assert.match(note, /AI候補/);
  assert.match(note, /未確認/);
  assert.match(note, /確認条件は何か/);
  assert.match(note, /a\.pdf/);
  assert.match(note, /s3:\/\/technical-kb\/docs\/a\.pdf/);
  assert.equal(buildResearchNote(answer), note);
});

test('does not create an adoptable note for clarify and not_found results', () => {
  for (const responseType of ['clarify', 'not_found']) {
    assert.throws(
      () => buildResearchNote({ mode: 'normal', query: 'question', responseType, content: 'no evidence', sourceDocuments: [], pageCandidates: [], clarifyQuestions: [] }),
      (error) => error.code === 'validation',
    );
  }
  assert.throws(() => buildResearchNote(null), (error) => error.code === 'validation');
  assert.throws(() => buildResearchNote({ mode: 'normal', query: 'q', responseType: 'pages', content: 'answer', sourceDocuments: [] }), (error) => error.code === 'validation');
});

function renderedCodeLiterals(markdown) {
  const values = [];
  renderToStaticMarkup(createElement(ReactMarkdown, {
    components: { code: ({ children }) => {
      values.push(String(children));
      return createElement('code', null, children);
    } },
  }, markdown));
  return values;
}

test('keeps untrusted source URI syntax inside literal Markdown code for export', async () => {
  for (const sourceUri of [
    's3://synthetic-bucket/docs/<img src="https://example.invalid/pixel.png">',
    's3://synthetic-bucket/docs/file`name``![image](https://example.invalid/pixel.png)`',
  ]) {
    const answer = await queryKnowledgeSource({
      baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '合成された構文試験',
      fetchImpl: fetchOk(normalPayload({ sourceDocuments: [{ documentName: '合成資料', sourceUri }] })),
    });
    assert.ok(renderedCodeLiterals(buildResearchNote(answer)).includes(sourceUri));
    assert.doesNotMatch(renderToStaticMarkup(createElement(ReactMarkdown, null, buildResearchNote(answer))), /<img\b/);
    assert.equal(answer.sourceDocuments[0].sourceUri, sourceUri);
  }
});

test('renders imported knowledge IDs as literals in generated target provenance', () => {
  const knowledgeId = 'SYNTH-<img src="https://example.invalid/pixel.png">`';
  const note = researchClient.buildResearchTargetNote({ knowledgeId, baseVersion: 1, manualBodyRevision: 0 });
  assert.ok(renderedCodeLiterals(note).includes(knowledgeId));
  assert.doesNotMatch(renderToStaticMarkup(createElement(ReactMarkdown, null, note)), /<img\b/);
  assert.match(note, /原版 v1/);
  assert.match(note, /検索時本文編集版 0/);
  for (const target of [null, { knowledgeId: '', baseVersion: 1, manualBodyRevision: 0 },
    { knowledgeId: 'SYNTH', baseVersion: 0, manualBodyRevision: 0 },
    { knowledgeId: 'SYNTH', baseVersion: 1, manualBodyRevision: -1 }]) {
    assert.throws(() => researchClient.buildResearchTargetNote(target));
  }
});

test('sends the optional model filter only for normal mode and never for law mode', async () => {
  const bodies = [];
  const run = (mode, extra) => queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode, query: '機種指定', ...extra,
    fetchImpl: fetchOk(normalPayload(), (_url, init) => bodies.push(JSON.parse(init.body))),
  });
  await run('normal', { modelType: ' AXIEZ ' });
  await run('law', { modelType: 'AXIEZ' });
  await run('normal', {});

  assert.deepEqual(bodies[0].filters, { modelType: 'AXIEZ' });
  assert.deepEqual(bodies[1].filters, {});
  assert.deepEqual(bodies[2].filters, {});
});

test('rejects malformed model filters before authentication or fetch', async () => {
  let calls = 0;
  const common = {
    baseUrl: BASE, getToken: async () => { calls += 1; return TOKEN; },
    fetchImpl: async () => { calls += 1; return response(normalPayload()); },
    query: 'question', mode: 'normal',
  };
  for (const modelType of ['', '   ', 1, null, 'a'.repeat(65), 'AX\u0000IEZ']) {
    await assert.rejects(queryKnowledgeSource({ ...common, modelType }), (error) => error.code === 'validation');
  }
  assert.equal(calls, 0);
});

async function queryWithKnowhow(knowhow) {
  return queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '合成された検索', includeKnowhow: true,
    modelType: 'AXIEZ', fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhow)),
  });
}

test('accepts the optional response-only model fit fields and keeps older payloads valid', async () => {
  const old = await queryWithKnowhow(knowhowPayload());
  assert.equal('modelFit' in old.knowhow.matches[0], false);
  for (const modelFit of ['matched', 'general', 'unknown']) {
    const knowhow = knowhowPayload();
    knowhow.matches[0].modelFit = modelFit;
    assert.equal((await queryWithKnowhow(knowhow)).knowhow.matches[0].modelFit, modelFit);
  }
  const other = knowhowPayload();
  other.matches[0].modelFit = 'other_product';
  other.matches[0].modelFitProducts = ['AXIEZ-LINKs'];
  const clean = (await queryWithKnowhow(other)).knowhow.matches[0];
  assert.equal(clean.modelFit, 'other_product');
  assert.deepEqual(clean.modelFitProducts, ['AXIEZ-LINKs']);
  other.matches[0].modelFitProducts = [];
  assert.deepEqual((await queryWithKnowhow(other)).knowhow.matches[0].modelFitProducts, []);
});

test('rejects malformed model fit fields instead of rendering them', async () => {
  const cases = [
    { modelFit: 'conflicting' },
    { modelFit: '' },
    { modelFit: 1 },
    { modelFit: null },
    { modelFitProducts: ['AXIEZ-LINKs'] },
    { modelFit: 'matched', modelFitProducts: ['AXIEZ-LINKs'] },
    { modelFit: 'other_product', modelFitProducts: 'AXIEZ-LINKs' },
    { modelFit: 'other_product', modelFitProducts: ['VFGLF'] },
    { modelFit: 'other_product', modelFitProducts: ['AXIEZ', 'AXIEZ'] },
    { modelFit: 'other_product', modelFitProducts: ['AXIEZ', 'AXIEZ-LINKs', 'NEXCUBE', 'メルシティ', 'メルワイド', 'エスカレーター', 'AXIEZ'] },
  ];
  for (const extra of cases) {
    const knowhow = knowhowPayload();
    Object.assign(knowhow.matches[0], extra);
    await assert.rejects(queryWithKnowhow(knowhow), (error) => error.code === 'invalid_response', JSON.stringify(extra));
  }
});

test('D16: knowhowOnly is sent only together with includeKnowhow', async () => {
  const bodies = [];
  await queryKnowledgeSource({
    baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '先輩相談', includeKnowhow: true, knowhowOnly: true,
    fetchImpl: fetchOk(normalPayloadWithKnowhow(knowhowPayload()), (_url, init) => bodies.push(JSON.parse(init.body))),
  });
  assert.deepEqual(bodies[0], { query: '先輩相談', mode: 'normal', filters: {}, includeKnowhow: true, knowhowOnly: true });
  for (const options of [{ knowhowOnly: true }, { includeKnowhow: true, knowhowOnly: 'true' }]) {
    await assert.rejects(queryKnowledgeSource({
      baseUrl: BASE, getToken: async () => TOKEN, mode: 'normal', query: '先輩相談', ...options,
      fetchImpl: fetchOk(normalPayload()),
    }), (error) => error.code === 'validation');
  }
});
