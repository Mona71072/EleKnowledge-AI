import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { LOGIN_ERROR_MESSAGES, loginErrorMessage, loginNextStep } from '../src/lib/login-error.mjs';

const FORBIDDEN_FRAGMENTS = ['Incorrect', 'Exception', 'Unknown error', 'Network Error', 'Failed to', 'http', 'Password attempts', 'User is disabled'];

function assertUserFacing(text) {
  assert.equal(typeof text, 'string');
  assert.ok(/[぀-ヿ]/u.test(text), `${text} must be Japanese`);
  for (const fragment of FORBIDDEN_FRAGMENTS) assert.ok(!text.includes(fragment), `${text} must not include ${fragment}`);
}

const cognitoError = (name, message = 'synthetic') => Object.assign(new Error(message), { name });

test('ログインの失敗: Cognito の名前と文で見分け、英語の文を出さずに次の手を含む日本語にする', () => {
  const cases = [
    [cognitoError('NotAuthorizedException', 'Incorrect username or password.'), 'wrongCredentials'],
    [cognitoError('NotAuthorizedException', 'Password attempts exceeded'), 'attemptsExceeded'],
    [cognitoError('NotAuthorizedException', 'User is disabled.'), 'userDisabled'],
    [cognitoError('UserNotFoundException', 'User does not exist.'), 'userNotFound'],
    [cognitoError('UserNotConfirmedException', 'User is not confirmed.'), 'notConfirmed'],
    [cognitoError('PasswordResetRequiredException', 'Password reset required for the user'), 'resetRequired'],
    [cognitoError('TooManyRequestsException', 'Too many requests'), 'tooManyRequests'],
    [cognitoError('LimitExceededException', 'Attempt limit exceeded, please try after some time.'), 'tooManyRequests'],
    [cognitoError('UserAlreadyAuthenticatedException', 'There is already a signed in user.'), 'alreadySignedIn'],
    [cognitoError('NetworkError', 'A network error has occurred.'), 'network'],
    [new TypeError('Failed to fetch'), 'network'],
    [cognitoError('InternalErrorException', 'An internal error occurred'), 'unknown'],
    [cognitoError('InvalidParameterException', 'Missing required parameter USERNAME'), 'unknown'],
    [undefined, 'unknown'],
    ['boom', 'unknown'],
  ];
  for (const [err, kind] of cases) {
    assert.equal(loginErrorMessage(err), LOGIN_ERROR_MESSAGES[kind], `${err?.name ?? err} → ${kind}`);
  }
  for (const text of Object.values(LOGIN_ERROR_MESSAGES)) {
    assertUserFacing(text);
    // 次に何をすればよいか（〜してください／〜できます）で終わる
    assert.match(text, /(ください|できます)。$/u, text);
  }
  // ログイン画面のリンクの文言（「パスワードを忘れた」「アカウントを作成」）と合わせる
  const loginPage = readFileSync(new URL('../src/app/login/page.tsx', import.meta.url), 'utf8');
  for (const label of ['パスワードを忘れた', 'アカウントを作成']) {
    assert.ok(loginPage.includes(label), label);
    assert.ok(Object.values(LOGIN_ERROR_MESSAGES).some((text) => text.includes(`「${label}」`)), label);
  }
});

test('ログインの結果: 確認が済んでいない・再設定が要る・そのほかの手続きが要る時は、次の画面へ進まない', () => {
  assert.deepEqual(loginNextStep({ isSignedIn: true, nextStep: { signInStep: 'DONE' } }), { kind: 'done' });
  assert.deepEqual(loginNextStep(undefined), { kind: 'done' });
  assert.deepEqual(loginNextStep({ isSignedIn: false, nextStep: { signInStep: 'DONE' } }), { kind: 'done' });
  assert.deepEqual(loginNextStep({ isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_UP' } }), { kind: 'confirmSignUp', message: LOGIN_ERROR_MESSAGES.notConfirmed });
  assert.deepEqual(loginNextStep({ isSignedIn: false, nextStep: { signInStep: 'RESET_PASSWORD' } }), { kind: 'resetPassword', message: LOGIN_ERROR_MESSAGES.resetRequired });
  for (const step of ['CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED', 'CONFIRM_SIGN_IN_WITH_TOTP_CODE', undefined]) {
    assert.deepEqual(loginNextStep({ isSignedIn: false, nextStep: { signInStep: step } }), { kind: 'blocked', message: LOGIN_ERROR_MESSAGES.incompleteStep }, String(step));
  }
});

// --- ログイン画面の handleSubmit を取り出して動かす ---

const loginAst = ts.createSourceFile('page.tsx', readFileSync(new URL('../src/app/login/page.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findVariable(ast, name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must exist`);
  return found;
}

function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}

async function submitLogin(signIn) {
  const events = { pushes: [], errors: [] };
  const context = {
    console: { error() {} }, Date,
    email: 'synthetic@example.invalid', password: 'synthetic-password', nextPath: '/chat',
    setError: (value) => { if (value) events.errors.push(value); }, setEmailError() {}, setPasswordError() {}, setLoading() {},
    validateEmail: () => true, validatePassword: () => true,
    signIn, router: { push: (path) => events.pushes.push(path) },
    loginErrorMessage, loginNextStep,
  };
  await compile(findVariable(loginAst, 'handleSubmit'), context)({ preventDefault() {} });
  return events;
}

test('ログイン画面: 完了した時だけ戻り先へ進み、確認が済んでいない時は確認の画面へ、ほかは案内を出して留まる', async () => {
  assert.deepEqual(await submitLogin(async () => ({ isSignedIn: true, nextStep: { signInStep: 'DONE' } })), { pushes: ['/chat'], errors: [] });
  assert.deepEqual(
    await submitLogin(async () => ({ isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_UP' } })),
    { pushes: ['/verify?email=synthetic%40example.invalid'], errors: [LOGIN_ERROR_MESSAGES.notConfirmed] },
  );
  assert.deepEqual(
    await submitLogin(async () => ({ isSignedIn: false, nextStep: { signInStep: 'RESET_PASSWORD' } })),
    { pushes: [], errors: [LOGIN_ERROR_MESSAGES.resetRequired] },
  );
  assert.deepEqual(
    await submitLogin(async () => ({ isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' } })),
    { pushes: [], errors: [LOGIN_ERROR_MESSAGES.incompleteStep] },
  );
});

test('ログイン画面: 失敗は Cognito の英語を出さず、確認が済んでいない例外の時だけ確認の画面へ移る', async () => {
  const internal = await submitLogin(async () => { throw cognitoError('InternalErrorException', 'An internal error occurred'); });
  assert.deepEqual(internal, { pushes: [], errors: [LOGIN_ERROR_MESSAGES.unknown] });
  const wrong = await submitLogin(async () => { throw cognitoError('NotAuthorizedException', 'Incorrect username or password.'); });
  assert.deepEqual(wrong, { pushes: [], errors: [LOGIN_ERROR_MESSAGES.wrongCredentials] });
  const unconfirmed = await submitLogin(async () => { throw cognitoError('UserNotConfirmedException'); });
  assert.deepEqual(unconfirmed.pushes, ['/verify?email=synthetic%40example.invalid']);
  assert.doesNotMatch(loginAst.getFullText(), /ログインに失敗しました: \$\{err\.message/u);
});
