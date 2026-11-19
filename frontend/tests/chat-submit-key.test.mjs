import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldSubmitChatOnKeyDown } from '../src/lib/chat-submit-key.mjs';

test('plain Enter submits once', () => {
  assert.equal(shouldSubmitChatOnKeyDown({ key: 'Enter', shiftKey: false }), true);
});

test('Shift+Enter keeps the newline behavior', () => {
  assert.equal(shouldSubmitChatOnKeyDown({ key: 'Enter', shiftKey: true }), false);
});

test('Enter during IME composition does not submit', () => {
  assert.equal(shouldSubmitChatOnKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: true } }), false);
});

test('legacy IME confirmation keyCode 229 does not submit', () => {
  assert.equal(shouldSubmitChatOnKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { keyCode: 229 } }), false);
});

test('other keys do not submit', () => {
  assert.equal(shouldSubmitChatOnKeyDown({ key: 'a', shiftKey: false }), false);
});
