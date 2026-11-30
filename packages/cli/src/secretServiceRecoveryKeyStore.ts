import {
  IDENTITIES_SERVICE,
  PROBE_PASSWORD,
  RECOVERY_KEY_SERVICE,
  type RecoveryKeyStore,
  recoveryKeyAccount,
} from "./recoveryKeyStore";
import type { TargetName } from "./targets";

interface SecretItem {
  readonly name: string;
  readonly service: string;
}

/** The part of `Bun.secrets` the keyring store uses. */
export interface SecretsApi {
  delete(item: SecretItem): Promise<boolean>;
  get(item: SecretItem): Promise<string | null>;
  set(item: SecretItem & { readonly value: string }): Promise<void>;
}

const UNLOCK_HINT =
  "tearleads keeps recovery keys in the desktop keyring (GNOME Keyring or another Secret Service), which logging in to the desktop unlocks; run it from a terminal in that session";

/** The keyring's reason on one line, with `secret` removed wherever it appears. */
function describeFailure(error: unknown, secret?: string): string {
  let text = error instanceof Error ? error.message : String(error);
  if (secret) text = text.split(secret).join("[recovery key]");
  return text.replace(/\s+/gu, " ").trim();
}

async function attempt<T>(
  failure: string,
  work: () => Promise<T>,
  secret?: string,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new Error(
      `Could not ${failure} (${describeFailure(error, secret)}). ${UNLOCK_HINT}.`,
    );
  }
}

/** Throws unless the keyring takes a write, so an empty answer is true. */
async function confirmUnlocked(
  secrets: SecretsApi,
  target: TargetName,
  failure: string,
): Promise<void> {
  const probe: SecretItem = {
    name: `${target}.probe`,
    service: RECOVERY_KEY_SERVICE,
  };
  await attempt(`${failure}, which refused a test write`, () =>
    secrets.set({ ...probe, value: PROBE_PASSWORD }),
  );
  await attempt(failure, () => secrets.delete(probe));
}

async function readKeyringItem(
  secrets: SecretsApi,
  target: TargetName,
  item: SecretItem,
  noun: string,
): Promise<string | null> {
  const failure = `read ${noun} from the keyring`;
  const value = await attempt(failure, () => secrets.get(item));
  if (value === null) await confirmUnlocked(secrets, target, failure);
  return value;
}

async function removeKeyringItem(
  secrets: SecretsApi,
  target: TargetName,
  item: SecretItem,
  noun: string,
): Promise<boolean> {
  const failure = `remove ${noun} from the keyring`;
  const removed = await attempt(failure, () => secrets.delete(item));
  if (!removed) await confirmUnlocked(secrets, target, failure);
  return removed;
}

async function saveKeyringItem(
  secrets: SecretsApi,
  item: SecretItem,
  value: string,
  noun: string,
  redactSecret?: string,
): Promise<void> {
  const failure = `save ${noun} in the keyring`;
  await attempt(failure, () => secrets.set({ ...item, value }), redactSecret);
  const saved = await attempt(failure, () => secrets.get(item));
  if (saved !== value) {
    throw new Error(
      `Could not ${failure}: the keyring accepted it, but it did not read back.`,
    );
  }
}

/**
 * The Linux desktop keyring, through the Secret Service (`Bun.secrets` over
 * libsecret). A locked keyring that cannot prompt answers a lookup with
 * nothing and a delete with false, as if no key were saved, so either answer
 * is confirmed with a throwaway write, which a locked keyring refuses.
 */
export function createSecretServiceRecoveryKeyStore(
  secrets: SecretsApi = Bun.secrets,
): RecoveryKeyStore {
  return {
    label: "the keyring",
    async read(target, signingFingerprint) {
      return readKeyringItem(
        secrets,
        target,
        {
          name: recoveryKeyAccount(target, signingFingerprint),
          service: RECOVERY_KEY_SERVICE,
        },
        "the recovery key",
      );
    },
    async readIndex(target) {
      return readKeyringItem(
        secrets,
        target,
        { name: target, service: IDENTITIES_SERVICE },
        "the saved identities",
      );
    },
    async remove(target, signingFingerprint) {
      return removeKeyringItem(
        secrets,
        target,
        {
          name: recoveryKeyAccount(target, signingFingerprint),
          service: RECOVERY_KEY_SERVICE,
        },
        "the recovery key",
      );
    },
    async removeIndex(target) {
      return removeKeyringItem(
        secrets,
        target,
        { name: target, service: IDENTITIES_SERVICE },
        "the saved identities",
      );
    },
    async removeLegacy(target) {
      return removeKeyringItem(
        secrets,
        target,
        { name: target, service: RECOVERY_KEY_SERVICE },
        "the legacy recovery key",
      );
    },
    async save(target, signingFingerprint, recoveryKey) {
      return saveKeyringItem(
        secrets,
        {
          name: recoveryKeyAccount(target, signingFingerprint),
          service: RECOVERY_KEY_SERVICE,
        },
        recoveryKey,
        "the recovery key",
        recoveryKey,
      );
    },
    async saveIndex(target, value) {
      return saveKeyringItem(
        secrets,
        { name: target, service: IDENTITIES_SERVICE },
        value,
        "the saved identities",
      );
    },
  };
}
