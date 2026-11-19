/**
 * チャット入力で Enter を送信として扱うかを返す。
 * 日本語変換中（isComposing / keyCode 229）の Enter は確定操作なので送信しない。
 * Shift+Enter は改行として扱う。
 */
export function shouldSubmitChatOnKeyDown(event) {
  return event.key === 'Enter'
    && !event.shiftKey
    && !event.nativeEvent?.isComposing
    && event.nativeEvent?.keyCode !== 229;
}
