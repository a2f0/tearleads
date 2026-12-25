import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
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

/**
 * The public keys of the account that `seedPhrase` belongs to. Its fingerprint names the
 * account's local database, so the page needs it before the engine can open that.
 */
export async function deriveSeedPhraseRootIdentity(
  seedPhrase: string,
): Promise<RootPublicIdentity> {
  const derived = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  try {
    return {
      encapsulationPublicKey: new Uint8Array(
        derived.encapsulationKeyPair.publicKey,
      ),
      signingFingerprint: await toFingerprint(
        derived.signingKeyPair.signingPublicKey,
      ),
      signingPublicKey: new Uint8Array(derived.signingKeyPair.signingPublicKey),
    };
  } finally {
    derived.signingKeyPair.signingPrivateKey.fill(0);
    derived.encapsulationKeyPair.secretKey.fill(0);
  }
}

/**
 * Orchestrates seed-phrase recovery in `rust-engine` mode: installs the
 * derived device-backed public identity so `AppRuntimeLifecycleProvider` opens
 * the target fingerprint's engine database, waits for schema readiness, runs
 * `recoverEngineWithSeedPhrase` without ever falling back to legacy SQLite,
 * and rolls back fresh-install identity state on any refusal or error.
 */
export async function runRustEngineSeedPhraseRecoveryWith(
  recover: (
    client: EngineClient,
    tearleads: Tearleads,
    apiBaseUrl: string | undefined,
    account: SeedPhraseAccount,
    options?: RecoverWithSeedPhraseOptions,
  ) => Promise<RecoverWithSeedPhraseOutcome>,
  input: {
    readonly apiBaseUrl: string | undefined;
    readonly clearDatabase?: (() => void) | undefined;
    readonly ensureIdentityDatabaseReady: (
      signingFingerprint: string,
    ) => Promise<void>;
    readonly getEngineClient?:
      | ((expectedSigningFingerprint?: string) => EngineClient | null)
      | undefined;
    readonly options?: RecoverWithSeedPhraseOptions | undefined;
    readonly rootIdentity: RootPublicIdentity;
    readonly seedPhrase: string;
    readonly tearleads: Tearleads;
  },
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
