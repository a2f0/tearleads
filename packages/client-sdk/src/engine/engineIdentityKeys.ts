import { SeedPhraseStatus } from "@tearleads/core";
import {
  createAsyncEngineProtoClients,
  IdentityCheckStatus,
} from "@tearleads/core/engine-wasm";
import {
  IDENTITY_SEED_PHRASE_WORDS,
  type IdentitySeedPhraseKeyPairs,
} from "@tearleads/crypto";
import type { IdentityKeyPackage, RootPublicIdentity } from "../client";
import { parseIdentityKeyPackage } from "../client/identity/keyPackage";
import {
  askShortLivedRustEngineWorker,
  type ShortLivedRustEngineWorkerOptions,
} from "../sqlite/engine-worker/shortLivedRustEngineWorker";

/** The keys of an identity that a seed phrase derives, and its fingerprint. */
export interface EngineSeedPhraseIdentity extends IdentitySeedPhraseKeyPairs {
  readonly signingFingerprint: string;
}

/** What the engine does with the keys of an identity before a database is open. */
export interface EngineIdentityKeys {
  /**
   * Reads a key package from outside this device. Throws unless its keys belong
   * together, and to its seed phrase if it has one.
   */
  checkPackage(keyPackage: unknown): Promise<IdentityKeyPackage>;
  /** A new seed phrase and the identity it derives. */
  create(): Promise<EngineSeedPhraseIdentity>;
  /** Throws if the phrase is not valid. */
  derive(seedPhrase: string): Promise<EngineSeedPhraseIdentity>;
  /** The same without any secret key leaving the engine. */
  derivePublic(seedPhrase: string): Promise<RootPublicIdentity>;
}

/** Sends one encoded engine request to an engine that needs no open database. */
export type EngineIdentityChannel = (
  requestBytes: Uint8Array,
) => Promise<Uint8Array>;

type IdentityClient = ReturnType<
  typeof createAsyncEngineProtoClients
>["identity"];
type DerivedIdentity = Awaited<ReturnType<IdentityClient["createIdentity"]>>;

function requireKeyPairs({ keyPairs }: Pick<DerivedIdentity, "keyPairs">) {
  if (!keyPairs) throw new Error("The engine derived no identity keys.");
  return keyPairs;
}

function toSeedPhraseIdentity(
  identity: Pick<
    DerivedIdentity,
    "keyPairs" | "seedPhrase" | "signingFingerprint"
  >,
): EngineSeedPhraseIdentity {
  const keyPairs = requireKeyPairs(identity);
  return {
    encapsulationKeyPair: {
      publicKey: keyPairs.encapsulationPublicKey,
      secretKey: keyPairs.encapsulationSecretKey,
    },
    seedPhrase: identity.seedPhrase,
    signingFingerprint: identity.signingFingerprint,
    signingKeyPair: {
      signingPrivateKey: keyPairs.signingSecretKey,
      signingPublicKey: keyPairs.signingPublicKey,
    },
  };
}

const PACKAGE_FAULTS: Partial<Record<IdentityCheckStatus, string>> = {
  [IdentityCheckStatus.SIGNING_KEY_UNUSABLE]:
    "signing private key could not sign",
  [IdentityCheckStatus.SIGNING_KEYS_DIFFER]:
    "signing private key does not match the public key",
  [IdentityCheckStatus.ENCAPSULATION_KEYS_DIFFER]:
    "encapsulation secret key does not match the public key",
  [IdentityCheckStatus.SEED_PHRASE_INVALID]: "seed phrase is invalid",
  [IdentityCheckStatus.SEED_PHRASE_DIFFERS]:
    "seed phrase does not match the key pairs",
};

async function checkPackage(
  identity: IdentityClient,
  value: unknown,
): Promise<IdentityKeyPackage> {
  const parsed = await parseIdentityKeyPackage(value);
  // A device-backed package holds public keys only.
  if (parsed.package.version === 2) return parsed.package;
  const { encapsulationKeyPair, signingKeyPair } = parsed;
  if (!encapsulationKeyPair || !signingKeyPair) {
    throw new Error("Invalid identity key package: key pairs are required.");
  }
  const { seedPhrase } = parsed.package;
  let checked: Awaited<ReturnType<IdentityClient["checkIdentity"]>>;
  try {
    checked = await identity.checkIdentity({
      keyPairs: {
        encapsulationPublicKey: encapsulationKeyPair.publicKey,
        encapsulationSecretKey: encapsulationKeyPair.secretKey,
        signingPublicKey: signingKeyPair.signingPublicKey,
        signingSecretKey: signingKeyPair.signingPrivateKey,
      },
      ...(seedPhrase ? { seedPhrase } : {}),
    });
  } finally {
    signingKeyPair.signingPrivateKey.fill(0);
    encapsulationKeyPair.secretKey.fill(0);
  }
  if (checked.status !== IdentityCheckStatus.VALID) {
    throw new Error(
      `Invalid identity key package: ${PACKAGE_FAULTS[checked.status] ?? "its keys could not be checked"}.`,
    );
  }
  return checked.seedPhrase
    ? { ...parsed.package, seedPhrase: checked.seedPhrase }
    : parsed.package;
}

function requireValidPhrase(status: SeedPhraseStatus): void {
  if (status === SeedPhraseStatus.WRONG_WORD_COUNT) {
    throw new Error(
      `Identity seed phrase must contain ${IDENTITY_SEED_PHRASE_WORDS} words.`,
    );
  }
  if (status !== SeedPhraseStatus.VALID) {
    throw new Error("Identity seed phrase is not a valid BIP39 phrase.");
  }
}

export function createEngineIdentityKeys(
  channel: EngineIdentityChannel,
): EngineIdentityKeys {
  const { identity } = createAsyncEngineProtoClients({ dispatch: channel });
  const derive = async (seedPhrase: string, publicOnly: boolean) => {
    const derived = await identity.deriveIdentity({ publicOnly, seedPhrase });
    requireValidPhrase(derived.status);
    return derived;
  };
  return {
    checkPackage: (keyPackage) => checkPackage(identity, keyPackage),
    async create() {
      return toSeedPhraseIdentity(await identity.createIdentity({}));
    },
    async derive(seedPhrase) {
      return toSeedPhraseIdentity(await derive(seedPhrase, false));
    },
    async derivePublic(seedPhrase) {
      const derived = await derive(seedPhrase, true);
      const keyPairs = requireKeyPairs(derived);
      return {
        encapsulationPublicKey: keyPairs.encapsulationPublicKey,
        signingFingerprint: derived.signingFingerprint,
        signingPublicKey: keyPairs.signingPublicKey,
      };
    },
  };
}

/** The engines of a native shell, each under the id that it was opened with. */
export interface EngineConnections {
  call(connectionId: string, requestBytes: Uint8Array): Promise<Uint8Array>;
  close(connectionId: string): Promise<void>;
  open(
    connectionId: string,
    options: {
      readonly dbName: string;
      readonly key: string;
      readonly persistence: "memory";
      readonly scopeKey: string;
    },
  ): Promise<void>;
}

/**
 * Asks a native engine over an empty in-memory database, which is closed after
 * each call.
 */
export function createNativeEngineIdentityKeys(
  connections: EngineConnections,
): EngineIdentityKeys {
  return createEngineIdentityKeys(async (requestBytes) => {
    const connectionId = crypto.randomUUID();
    await connections.open(connectionId, {
      dbName: `identity-keys-${connectionId}`,
      // Nothing is stored, so there is nothing for a key to protect.
      key: "0".repeat(64),
      persistence: "memory",
      scopeKey: "identity-keys",
    });
    try {
      return await connections.call(connectionId, requestBytes);
    } finally {
      try {
        await connections.close(connectionId);
      } catch {
        // Best-effort close of the empty in-memory engine so a close error
        // neither masks a call error nor drops `responseBytes` unzeroed.
      }
    }
  });
}

/** Asks a short-lived `/engine-worker.js` for each call. */
export function createBrowserEngineIdentityKeys(
  options: ShortLivedRustEngineWorkerOptions = {},
): EngineIdentityKeys {
  return createEngineIdentityKeys(async (bytes) => {
    const payload = await askShortLivedRustEngineWorker(
      options,
      { bytes, id: 1, method: "rawProto" },
      "Asking the engine for the keys of an identity",
    );
    if (payload.kind !== "rawProto") {
      throw new Error("The engine worker answered an identity call wrongly.");
    }
    return payload.bytes;
  });
}
