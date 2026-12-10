import {
  createNativeKeychainBackend,
  type NativeKeychainBackend,
  NativeKeychainError,
} from "@tearleads/core/native";

const DEFAULT_DESKTOP_RECOVERY_KEYCHAIN_SERVICE =
  "com.tearleads.app.desktop.recovery";
const KEYCHAIN_PROBE_ACCOUNT = "__tearleads_desktop_keychain_probe__";
const LATEST_RECOVERY_ACCOUNT_KEY = "__tearleads_latest_recovery_account__";

export interface NativeKeychainManagerOptions {
  readonly backend?: NativeKeychainBackend | undefined;
  readonly service?: string | undefined;
}

function isUnavailableKeychainError(error: unknown): boolean {
  return (
    error instanceof NativeKeychainError &&
    (error.kind === "unavailable" || error.kind === "locked")
  );
}

export class NativeKeychainManager {
  private readonly backend: NativeKeychainBackend;
  private readonly service: string;

  constructor(options: NativeKeychainManagerOptions = {}) {
    this.backend = options.backend ?? createNativeKeychainBackend();
    this.service = options.service ?? DEFAULT_DESKTOP_RECOVERY_KEYCHAIN_SERVICE;
  }

  /**
   * Non-prompting startup probe: reads a sentinel item that normally does not
   * exist (`null`) so unlocked macOS Keychain / Linux Secret Service returns
   * `true`, while headless CI, locked keychains, or unsupported platforms return
   * `false` without blocking startup.
   */
  probeAvailable(): boolean {
    try {
      this.backend.get(this.service, KEYCHAIN_PROBE_ACCOUNT);
      return true;
    } catch {
      return false;
    }
  }

  saveRecovery(input: {
    readonly account: string;
    readonly passphrase: string;
  }): { readonly outcome: "saved" | "unavailable" } {
    if (
      input.account.length === 0 ||
      input.passphrase.length === 0 ||
      input.account === KEYCHAIN_PROBE_ACCOUNT ||
      input.account === LATEST_RECOVERY_ACCOUNT_KEY
    ) {
      throw new Error(
        "Recovery keychain entry requires a valid account and passphrase.",
      );
    }
    try {
      this.backend.set(this.service, input.account, input.passphrase);
      this.backend.set(
        this.service,
        LATEST_RECOVERY_ACCOUNT_KEY,
        input.account,
      );
      return { outcome: "saved" };
    } catch (error) {
      if (isUnavailableKeychainError(error)) {
        return { outcome: "unavailable" };
      }
      throw error;
    }
  }

  pickRecovery(): { readonly passphrase: string | null } {
    try {
      const latestAccount = this.backend.get(
        this.service,
        LATEST_RECOVERY_ACCOUNT_KEY,
      );
      if (!latestAccount) {
        return { passphrase: null };
      }
      const passphrase = this.backend.get(this.service, latestAccount);
      return { passphrase };
    } catch (error) {
      if (isUnavailableKeychainError(error)) {
        return { passphrase: null };
      }
      throw error;
    }
  }
}
