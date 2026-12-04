/**
 * ログイン画面で、ログインが失敗した・完了しなかった時に出す文を決める。
 *
 * Cognito（Amplify の signIn）の英語の文（`Incorrect username or password.` など）や例外の名前は出さず、
 * 例外の名前と、名前だけでは分からない時の Cognito の文の形で、日本語の固定の文に切り替える。
 *
 * aws-amplify v6 の signIn は、メールアドレスの確認が済んでいない時やパスワードの再設定が要る時に
 * 例外を投げず、`{ isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_UP' | 'RESET_PASSWORD' } }`
 * を返す（@aws-amplify/auth の utils/signInHelpers の handleSignInError 相当）。結果を見ずに次の画面へ進むと、
 * 開いた先でログインが無いと判定されてログイン画面へ戻り、何も出ないまま繰り返すため、結果も見る。
 */

export const LOGIN_ERROR_MESSAGES = Object.freeze({
  wrongCredentials: 'メールアドレスまたはパスワードが正しくありません。入力を確かめてから、もう一度ログインしてください。パスワードを忘れた場合は「パスワードを忘れた」から再設定できます。',
  attemptsExceeded: 'パスワードの入力の誤りが続いたため、一時的にログインできません。しばらく待ってから、もう一度ログインしてください。パスワードを忘れた場合は「パスワードを忘れた」から再設定できます。',
  userDisabled: 'このアカウントは現在使えない状態です。管理者にお問い合わせください。',
  userNotFound: 'このメールアドレスで登録されたアカウントが見つかりません。メールアドレスを確かめるか、「アカウントを作成」から登録してください。',
  notConfirmed: 'メールアドレスの確認が済んでいません。確認の画面に移ります。届いたメールの確認コードを入力してください。',
  resetRequired: 'パスワードの再設定が必要です。「パスワードを忘れた」から再設定してから、ログインしてください。',
  tooManyRequests: 'ログインの試行が多すぎます。しばらく待ってから、もう一度ログインしてください。',
  network: '通信できなかったため、ログインできませんでした。ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、もう一度ログインしてください。',
  alreadySignedIn: 'すでにログインしています。ページを再読み込みしてから、もう一度ログインしてください。',
  incompleteStep: 'ログインを完了できませんでした。このアカウントには追加の手続きが必要です。管理者にお問い合わせください。',
  unknown: 'ログインできませんでした。少し待ってから、もう一度ログインしてください。続く場合は管理者にお問い合わせください。',
});

/**
 * signIn が投げた失敗から、利用者に出す文を返す。
 * @param {unknown} err
 * @returns {string}
 */
export function loginErrorMessage(err) {
  const e = err && typeof err === 'object' ? /** @type {{ name?: unknown, message?: unknown }} */ (err) : {};
  const name = typeof e.name === 'string' ? e.name : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (name === 'NotAuthorizedException') {
    // Cognito は、試行の上限・無効なアカウントも同じ名前で返し、文で分ける
    if (/attempts exceeded/iu.test(message)) return LOGIN_ERROR_MESSAGES.attemptsExceeded;
    if (/disabled/iu.test(message)) return LOGIN_ERROR_MESSAGES.userDisabled;
    return LOGIN_ERROR_MESSAGES.wrongCredentials;
  }
  if (name === 'UserNotFoundException') return LOGIN_ERROR_MESSAGES.userNotFound;
  if (name === 'UserNotConfirmedException') return LOGIN_ERROR_MESSAGES.notConfirmed;
  if (name === 'PasswordResetRequiredException') return LOGIN_ERROR_MESSAGES.resetRequired;
  if (name === 'TooManyRequestsException' || name === 'LimitExceededException') return LOGIN_ERROR_MESSAGES.tooManyRequests;
  if (name === 'UserAlreadyAuthenticatedException') return LOGIN_ERROR_MESSAGES.alreadySignedIn;
  if (name === 'NetworkError' || /network/iu.test(message) || /failed to fetch/iu.test(message)) return LOGIN_ERROR_MESSAGES.network;
  return LOGIN_ERROR_MESSAGES.unknown;
}

/**
 * signIn の結果（例外ではなく、完了しなかった時）から、次の動きを決める。
 * @param {unknown} result signIn の戻り値
 * @returns {{ kind: 'done' } | { kind: 'confirmSignUp', message: string } | { kind: 'resetPassword', message: string } | { kind: 'blocked', message: string }}
 */
export function loginNextStep(result) {
  const r = result && typeof result === 'object' ? /** @type {{ isSignedIn?: unknown, nextStep?: { signInStep?: unknown } }} */ (result) : {};
  // 結果の形が分からない時（以前の版・テスト用の差し替え）は、今までどおり次の画面へ進む
  if (r.isSignedIn !== false) return { kind: 'done' };
  const step = r.nextStep && typeof r.nextStep === 'object' ? r.nextStep.signInStep : undefined;
  if (step === 'DONE') return { kind: 'done' };
  if (step === 'CONFIRM_SIGN_UP') return { kind: 'confirmSignUp', message: LOGIN_ERROR_MESSAGES.notConfirmed };
  if (step === 'RESET_PASSWORD') return { kind: 'resetPassword', message: LOGIN_ERROR_MESSAGES.resetRequired };
  return { kind: 'blocked', message: LOGIN_ERROR_MESSAGES.incompleteStep };
}
