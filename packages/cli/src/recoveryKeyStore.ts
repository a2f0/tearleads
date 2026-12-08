import {
  createNativeKeychainBackend,
  type NativeKeychainBackend,
  NativeKeychainError,
} from "@tearleads/core/native";
import { isSigningFingerprint } from "./signingFingerprint";
import type { TargetName } from "./targets";

/** Where the CLI keeps per-identity recovery keys and each target's index. */
export interface RecoveryKeyStore {
  /** The store as messages name it, such as "the Keychain". */
  readonly label: string;
  read(target: TargetName, signingFingerprint: string): Promise<string | null>;
  readIndex(target: TargetName): Promise<string | null>;
  remove(target: TargetName, signingFingerprint: string): Promise<boolean>;
  removeIndex(target: TargetName): Promise<boolean>;
  /** Removes a pre-multi-identity single-key item stored under `<target>`. */
  removeLegacy(target: TargetName): Promise<boolean>;
  save(
    target: TargetName,
    signingFingerprint: string,
    recoveryKey: string,
  ): Promise<void>;
  saveIndex(target: TargetName, value: string): Promise<void>;
}

/** The service every saved recovery key is filed under, one item per identity. */
export const RECOVERY_KEY_SERVICE = "com.tearleads.cli.recovery-key";
/** The service holding each target's saved-identity list and active pointer. */
export const IDENTITIES_SERVICE = "com.tearleads.cli.identities";

export type KeychainPlatform = "darwin" | "linux" | "other";

interface PlatformCopy {
  readonly alwaysHintOnOps: boolean;
  readonly label: string;
  readonly unlockHint: string;
}

const PLATFORM_COPY: Record<KeychainPlatform, PlatformCopy> = {
  darwin: {
    alwaysHintOnOps: false,
    label: "the Keychain",
    unlockHint:
      "If this terminal runs inside tmux, screen, or SSH, run `security unlock-keychain` or use a Terminal window in your desktop session; if the item was created by an older CLI or Bun build, delete it in Keychain Access and run `tearleads login` again",
  },
  linux: {
    alwaysHintOnOps: true,
    label: "the keyring",
    unlockHint:
      "tearleads keeps recovery keys in the desktop keyring (GNOME Keyring or another Secret Service), which logging in to the desktop unlocks; run it from a terminal in that session",
  },
  other: {
    alwaysHintOnOps: false,
    label: "the credential store",
    unlockHint:
      "tearleads keeps recovery keys in the macOS Keychain or a Linux desktop keyring only",
  },
};

function resolveKeychainPlatform(
  platform: string = process.platform,
): KeychainPlatform {
  if (platform === "darwin" || platform === "linux") {
    return platform;
  }
  return "other";
}

/** The account/name under which an identity's recovery key is filed. */
export function recoveryKeyAccount(
  target: TargetName,
  signingFingerprint: string,
): string {
  if (!isSigningFingerprint(signingFingerprint)) {
    throw new Error("A saved recovery key is named for a signing fingerprint.");
  }
  return `${target}:${signingFingerprint}`;
}

/**
 * Formats an OS keychain failure on one line, removing `secret` wherever it
 * appears so recovery keys never leak into error messages.
 */
function describeFailure(error: unknown, secret?: string): string {
  let text = error instanceof Error ? error.message : String(error);
  if (secret) text = text.split(secret).join("[recovery key]");
  return text.replace(/\s+/gu, " ").trim();
}

function shouldAttachUnlockHint(error: unknown, alwaysHint: boolean): boolean {
  if (alwaysHint) return true;
  return (
    error instanceof NativeKeychainError &&
    (error.kind === "locked" || error.kind === "unavailable")
  );
}

function runKeychainOp<T>(
  copy: PlatformCopy,
  failure: string,
  work: () => T,
  options?: { readonly alwaysHint?: boolean; readonly redactSecret?: string },
): T {
  try {
    return work();
  } catch (error) {
    const detail = describeFailure(error, options?.redactSecret);
    const suffix = shouldAttachUnlockHint(error, options?.alwaysHint === true)
      ? ` ${copy.unlockHint}.`
      : "";
    throw new Error(`Could not ${failure} (${detail}).${suffix}`, {
      cause: error,
    });
  }
}

export interface NativeRecoveryKeyStoreOptions {
  readonly backend?: NativeKeychainBackend | undefined;
  readonly platform?: KeychainPlatform | undefined;
}

interface KeychainContext {
  readonly backend: NativeKeychainBackend;
  readonly copy: PlatformCopy;
}

function readKeychainItem(
  ctx: KeychainContext,
  service: string,
  account: string,
  noun: string,
): string | null {
  return runKeychainOp(
    ctx.copy,
    `read ${noun} from ${ctx.copy.label}`,
    () => ctx.backend.get(service, account),
    { alwaysHint: ctx.copy.alwaysHintOnOps },
  );
}

function removeKeychainItem(
  ctx: KeychainContext,
  service: string,
  account: string,
  noun: string,
): boolean {
  return runKeychainOp(
    ctx.copy,
    `remove ${noun} from ${ctx.copy.label}`,
    () => ctx.backend.delete(service, account),
    { alwaysHint: ctx.copy.alwaysHintOnOps },
  );
}

function saveKeychainItem(
  ctx: KeychainContext,
  service: string,
  account: string,
  value: string,
  noun: string,
  redactSecret?: string,
): void {
  const failure = `save ${noun} in ${ctx.copy.label}`;
  runKeychainOp(
    ctx.copy,
    failure,
    () => ctx.backend.set(service, account, value),
    {
      alwaysHint: true,
      ...(redactSecret === undefined ? {} : { redactSecret }),
    },
  );
  const saved = runKeychainOp(
    ctx.copy,
    `verify ${noun} in ${ctx.copy.label}`,
    () => ctx.backend.get(service, account),
    { alwaysHint: ctx.copy.alwaysHintOnOps },
  );
  if (saved !== value) {
    throw new Error(
      `Could not ${failure}: ${ctx.copy.label} accepted it, but it did not read back.`,
    );
  }
}

/**
 * Native OS credential store backed by `@tearleads/core/native` (macOS
 * Security.framework Keychain or Linux pure-Rust D-Bus Secret Service).
 * Secrets travel directly in-process over zeroized native buffers, never
 * through subprocess arguments, stdin pipes, or `libsecret` probe writes.
 */
export function createNativeRecoveryKeyStore(
  options: NativeRecoveryKeyStoreOptions = {},
): RecoveryKeyStore {
  const platform = options.platform ?? resolveKeychainPlatform();
  const ctx: KeychainContext = {
    backend: options.backend ?? createNativeKeychainBackend(),
    copy: PLATFORM_COPY[platform],
  };

  return {
    label: ctx.copy.label,
    async read(target, signingFingerprint) {
      return readKeychainItem(
        ctx,
        RECOVERY_KEY_SERVICE,
        recoveryKeyAccount(target, signingFingerprint),
        "the recovery key",
      );
    },
    async readIndex(target) {
      return readKeychainItem(
        ctx,
        IDENTITIES_SERVICE,
        target,
        "the saved identities",
      );
    },
    async remove(target, signingFingerprint) {
      return removeKeychainItem(
        ctx,
        RECOVERY_KEY_SERVICE,
        recoveryKeyAccount(target, signingFingerprint),
        "the recovery key",
      );
    },
    async removeIndex(target) {
      return removeKeychainItem(
        ctx,
        IDENTITIES_SERVICE,
        target,
        "the saved identities",
      );
    },
    async removeLegacy(target) {
      return removeKeychainItem(
        ctx,
        RECOVERY_KEY_SERVICE,
        target,
        "the legacy recovery key",
      );
    },
    async save(target, signingFingerprint, recoveryKey) {
      saveKeychainItem(
        ctx,
        RECOVERY_KEY_SERVICE,
        recoveryKeyAccount(target, signingFingerprint),
        recoveryKey,
        "the recovery key",
        recoveryKey,
      );
    },
    async saveIndex(target, value) {
      saveKeychainItem(
        ctx,
        IDENTITIES_SERVICE,
        target,
        value,
        "the saved identities",
      );
    },
  };
}
