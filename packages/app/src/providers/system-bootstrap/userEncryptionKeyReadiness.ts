import type { EngineDeviceEnrollmentState } from "../engine/useEngineDeviceEnrollment";

/**
 * True while an authenticated session backed by `InstallDeviceKeyHolder` has
 * not yet populated epoch-1 user encryption keys (for example, between
 * `commitSignedIn` and `enrollAfterSignIn`, or during cold-start SQLite key
 * hydration).
 *
 * A `undefined` value means the runtime carries no device-key holder (narrow
 * unit-test mocks), so it is treated as ready rather than waiting.
 */
function isAwaitingUserEncryptionKeys(runtime: {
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

/**
 * Engine-aware variant of {@link isAwaitingUserEncryptionKeys}: in Rust-engine
 * mode, epoch keys live inside the engine's enrolled-device keychain rather
 * than JS `InstallDeviceKeyHolder`.
 */
export function isAwaitingUserEncryptionKeysForRuntime(input: {
  readonly apiBaseUrl: string | null | undefined;
  readonly engineClient: unknown;
  readonly engineEnrollment: EngineDeviceEnrollmentState;
  readonly runtime: {
    readonly auth: {
      readonly isAuthenticated: boolean;
      readonly userId?: string | null | undefined;
    };
    readonly crypto: {
      readonly userEncryptionSecretKeys?: readonly unknown[] | undefined;
    };
  };
}): boolean {
  const { apiBaseUrl, engineClient, engineEnrollment, runtime } = input;
  if (
    engineClient &&
    apiBaseUrl &&
    runtime.auth.isAuthenticated &&
    runtime.auth.userId
  ) {
    if (
      !engineEnrollment.loaded ||
      engineEnrollment.enrollment?.status === "pending"
    ) {
      return true;
    }
    const engineHasUserEncryptionKeys =
      engineEnrollment.enrollment?.status === "enrolled" &&
      (engineEnrollment.enrollment.keyEpochCount ?? 0) > 0;
    return (
      !engineHasUserEncryptionKeys && isAwaitingUserEncryptionKeys(runtime)
    );
  }
  return isAwaitingUserEncryptionKeys(runtime);
}
