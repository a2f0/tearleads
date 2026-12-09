/**
 * True while an authenticated session backed by `InstallDeviceKeyHolder` has
 * not yet populated epoch-1 user encryption keys (for example, between
 * `commitSignedIn` and `enrollAfterSignIn`, or during cold-start SQLite key
 * hydration).
 *
 * A `undefined` value means the runtime carries no device-key holder (narrow
 * unit-test mocks), so it is treated as ready rather than waiting.
 */
export function isAwaitingUserEncryptionKeys(runtime: {
  readonly auth: { readonly isAuthenticated: boolean };
  readonly crypto: {
    readonly userEncryptionSecretKeys?: readonly unknown[] | undefined;
  };
}): boolean {
  return (
    runtime.auth.isAuthenticated &&
    Array.isArray(runtime.crypto.userEncryptionSecretKeys) &&
    runtime.crypto.userEncryptionSecretKeys.length === 0
  );
}
