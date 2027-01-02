import type {
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RootPublicIdentity,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";

/** An account to recover: its seed phrase, and the public keys that come of it. */
export interface SeedPhraseAccount {
  readonly rootIdentity: RootPublicIdentity;
  readonly seedPhrase: string;
}

/** An account to recover, and what its engine and database are opened with. */
export interface SeedPhraseRecoveryInput extends SeedPhraseAccount {
  readonly apiBaseUrl: string | undefined;
  readonly clearDatabase?: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly getEngineClient?:
    | ((expectedSigningFingerprint?: string) => EngineClient | null)
    | undefined;
  readonly options?: RecoverWithSeedPhraseOptions | undefined;
  readonly tearleads: Tearleads;
}

/**
 * Orchestrates seed-phrase recovery via the Rust engine: installs the derived
 * device-backed public identity so `AppRuntimeLifecycleProvider` opens the
 * target fingerprint's engine database, waits for schema readiness, runs
 * `recoverEngineWithSeedPhrase`, and rolls back fresh-install identity state
 * on any refusal or error.
 */
export async function runRustEngineSeedPhraseRecoveryWith(
  recover: (
    client: EngineClient,
    tearleads: Tearleads,
    apiBaseUrl: string | undefined,
    account: SeedPhraseAccount,
    options?: RecoverWithSeedPhraseOptions,
  ) => Promise<RecoverWithSeedPhraseOutcome>,
  input: SeedPhraseRecoveryInput,
): Promise<RecoverWithSeedPhraseOutcome> {
  const {
    clearDatabase,
    ensureIdentityDatabaseReady,
    getEngineClient,
    options,
    rootIdentity,
    seedPhrase,
    tearleads,
  } = input;
  const { signingFingerprint } = rootIdentity;
  const hadExistingIdentity = tearleads.identity.signingFingerprint !== null;
  const rollbackFreshIdentity = () => {
    if (!hadExistingIdentity) {
      tearleads.identity.destroy();
      clearDatabase?.();
    }
  };
  try {
    if (!hadExistingIdentity) {
      await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
    }
    await ensureIdentityDatabaseReady(signingFingerprint);
    const activeEngineClient = getEngineClient?.(signingFingerprint) ?? null;
    if (!activeEngineClient) {
      rollbackFreshIdentity();
      return {
        reason: "Local database engine is not ready for seed-phrase recovery.",
        status: "unavailable",
      };
    }
    const outcome = await recover(
      activeEngineClient,
      tearleads,
      input.apiBaseUrl,
      { rootIdentity, seedPhrase },
      options,
    );
    if (outcome.status !== "recovered") {
      rollbackFreshIdentity();
    }
    return outcome;
  } catch (error: unknown) {
    rollbackFreshIdentity();
    throw error;
  }
}
