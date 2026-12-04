/**
 * チャット画面（通常・法令）で、送信以外の操作が失敗した時や、期待どおりに動かない場面で出す文。
 * 送信の失敗の文は chat-send-error.mjs に置く。
 *
 * 画面の語にそろえる（「セッション」ではなく「会話」。新しい会話のボタンは「新規チャット」）。
 * 文は「何が起きたか」＋「次に何をすればよいか」にする。
 */

/** 操作ごとの「何ができなかったか」と「次に何をすればよいか」 */
const LOAD_ACTIONS = Object.freeze({
  list: Object.freeze({
    what: '会話の一覧を読み込めませんでした',
    next: '新しい質問はこのまま送れます。一覧を見る時は、少し待ってからページを再読み込みしてください。',
    networkNext: 'ネットワークの接続を確かめてから、ページを再読み込みしてください。',
  }),
  open: Object.freeze({
    what: '会話を開けませんでした',
    next: '少し待ってから、会話の一覧からもう一度開いてください。続く場合は、ページを再読み込みしてください。',
    networkNext: 'ネットワークの接続を確かめてから、会話の一覧からもう一度開いてください。',
  }),
  delete: Object.freeze({
    what: '会話を削除できませんでした',
    next: '少し待ってから、もう一度削除してください。',
    networkNext: 'ネットワークの接続を確かめてから、もう一度削除してください。',
  }),
});

export const CHAT_PAGE_MESSAGES = Object.freeze({
  listFailed: `${LOAD_ACTIONS.list.what}。${LOAD_ACTIONS.list.next}`,
  listNetwork: `通信できなかったため、${LOAD_ACTIONS.list.what}。${LOAD_ACTIONS.list.networkNext}`,
  openFailed: `${LOAD_ACTIONS.open.what}。${LOAD_ACTIONS.open.next}`,
  openNetwork: `通信できなかったため、${LOAD_ACTIONS.open.what}。${LOAD_ACTIONS.open.networkNext}`,
  openNotFound: 'この会話は見つかりませんでした。削除された可能性があります。ページを再読み込みして、会話の一覧を確かめてください。',
  deleteFailed: `${LOAD_ACTIONS.delete.what}。${LOAD_ACTIONS.delete.next}`,
  deleteNetwork: `通信できなかったため、${LOAD_ACTIONS.delete.what}。${LOAD_ACTIONS.delete.networkNext}`,
  // 削除の 401 は、ログイン画面へは送らない（その場で案内する）
  deleteSignedOut: `ログインの状態を確かめられなかったため、${LOAD_ACTIONS.delete.what}。ページを再読み込みしてください。ログイン画面が出たら、ログインし直してください。`,
  deleteConfirm: 'この会話を削除しますか？',
  // チャットの上の帯（障害・メンテナンスの案内）が読めない時。チャットは使えるので、止めずに知らせるだけにする
  noticesFailed: 'お知らせ（障害やメンテナンスの案内）を読み込めませんでした。チャットはこのまま使えます。案内を確かめる時は、少し待ってからページを再読み込みしてください。',
  copyFailed: 'コピーできませんでした。回答の文を選んでからコピーしてください。',
  // 会話の一覧（左の列）
  sessionsEmpty: 'まだ会話はありません。質問を送ると、ここに表示されます。',
  sessionsUnavailable: '会話の一覧を読み込めませんでした。ページを再読み込みしてください。',
  // 管理者が、ほかの利用者の会話を見ている時（送信できない）
  readOnlyNotice: '管理者として、ほかの利用者の会話を見ています（読み取り専用のため、質問は送れません）。質問する時は「新規チャット」から始めてください。',
  readOnlyPlaceholder: '読み取り専用の会話のため、質問は送れません',
});

/** じっくり調べるの進み具合の欄（ChatResearchStatus）に出す、失敗・確認できない時の文 */
export const RESEARCH_STATUS_MESSAGES = Object.freeze({
  dispatchTimeout: '混み合っていて開始できませんでした。回数は消費していません。少し待ってからもう一度送るか、下の「通常モードで質問する」から質問してください。',
  unavailable: '結果を確認できませんでした。チャット履歴に回答が保存されている場合があります。少し待ってからページを再読み込みし、会話の一覧から開き直してください。',
  failed: '調査を完了できませんでした。通常モードで質問を続けられます。',
});

/**
 * 応答が届かなかった（通信の失敗）か。axios は応答の無い失敗に response を付けない。
 * @param {any} err
 */
function isNetworkFailure(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'NetworkError') return true;
  return err.isAxiosError === true && !err.response;
}

/**
 * 会話の一覧・会話を開く・削除の失敗から、利用者に出す文を返す（一覧と開くの 401 は、呼ぶ側でログイン画面へ送る。
 * 削除の 401 は送らず、ここの文を出す）。
 * サーバーの英語（`Session not found`・`An unexpected error occurred`）や状態コードは出さない。
 * @param {'list' | 'open' | 'delete'} action
 * @param {unknown} err
 * @returns {string}
 */
export function chatLoadErrorMessage(action, err) {
  const e = /** @type {any} */ (err);
  if (action === 'list') return isNetworkFailure(e) ? CHAT_PAGE_MESSAGES.listNetwork : CHAT_PAGE_MESSAGES.listFailed;
  if (action === 'delete') {
    if (isNetworkFailure(e)) return CHAT_PAGE_MESSAGES.deleteNetwork;
    // API の 401 と、送る前にトークンを取れなかった時（画面が status: 401 の失敗を投げる）の両方
    return (e?.response?.status ?? e?.status) === 401 ? CHAT_PAGE_MESSAGES.deleteSignedOut : CHAT_PAGE_MESSAGES.deleteFailed;
  }
  if (isNetworkFailure(e)) return CHAT_PAGE_MESSAGES.openNetwork;
  return e?.response?.status === 404 ? CHAT_PAGE_MESSAGES.openNotFound : CHAT_PAGE_MESSAGES.openFailed;
}
