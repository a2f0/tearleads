import {
  createIdentitySeedPhrase,
  type EncapsulationKeyPair,
  generateIdentityKeyPairsFromSeedPhrase,
  type SigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { errorMessage } from "../../data/shared/errorMessage";
import { createListenerSet } from "../../data/shared/listenerSet";
import {
  createIdentityKeyPackage,
  deriveRootIdentity,
  type IdentityKeyPackage,
  parseIdentityKeyPackage,
  type RootPublicIdentity,
} from "./keyPackage";

export type { RootPublicIdentity };

export interface IdentityOptions {
  encapsulationKeyPair?: EncapsulationKeyPair | null | undefined;
  rootIdentity?: RootPublicIdentity | null | undefined;
  seedPhrase?: string | null | undefined;
  signingFingerprint?: string | null | undefined;
  signingKeyPair?: SigningKeyPair | null | undefined;
}

export interface IdentitySnapshot {
  encapsulationKeyPair: EncapsulationKeyPair | null;
  rootIdentity: RootPublicIdentity | null;
  seedPhrase: string | null;
  signingFingerprint: string | null;
  signingKeyPair: SigningKeyPair | null;
}

export interface IdentityGenerationResult extends IdentitySnapshot {
  rootContainerCreated: boolean;
  rootContainerId: string;
  userId: string | null;
}

export type IdentityListener = () => void;

export interface Identity {
  readonly encapsulationKeyPair: EncapsulationKeyPair | null;
  readonly rootIdentity: RootPublicIdentity | null;
  readonly seedPhrase: string | null;
  readonly signingFingerprint: string | null;
  readonly signingKeyPair: SigningKeyPair | null;
  readonly snapshot: IdentitySnapshot;
  destroy(): void;
  /** Drops local root private keys and seed phrase while keeping public root identity. */
  discardRootSecrets(): Promise<IdentitySnapshot>;
  exportKeyPackage(): Promise<IdentityKeyPackage>;
  generate(): Promise<IdentityGenerationResult>;
  /**
   * Takes over a package that this device saved, or that
   * `EngineIdentityKeys.checkPackage` accepted. Only its fingerprint is checked.
   */
  importKeyPackage(keyPackage: IdentityKeyPackage): Promise<IdentitySnapshot>;
  importSeedPhrase(seedPhrase: string): Promise<IdentitySnapshot>;
  requireSigningKeyPair(operation?: string): SigningKeyPair;
  refreshSigningFingerprint(): Promise<string | null>;
  setDeviceBackedIdentity(
    rootIdentity: RootPublicIdentity,
  ): Promise<IdentitySnapshot>;
  setKeyPairs(options: {
    encapsulationKeyPair: EncapsulationKeyPair | null;
    rootIdentity?: RootPublicIdentity | null | undefined;
    seedPhrase?: string | null | undefined;
    signingFingerprint?: string | null | undefined;
    signingKeyPair: SigningKeyPair | null;
  }): Promise<IdentitySnapshot>;
  subscribe(listener: IdentityListener): () => void;
}

interface IdentityGenerationContext {
  rootContainerCreated: boolean;
  rootContainerId: string;
  userId: string | null;
}

interface IdentityRuntimeHooks {
  assertReadyForGeneration?: (() => void) | undefined;
  bootstrapLocalRootContainer?:
    | ((
        isCurrent: () => boolean,
      ) => Promise<{ containerId: string; created: boolean }>)
    | undefined;
  getUserId?: (() => string | null) | undefined;
}

export interface PreparedIdentityChange {
  isCurrent(): boolean;
  commit(): void;
}

/** Blobs prepares a store; tests use a no-op. Commit only assigns prepared state. */
interface IdentityChangePreparation {
  prepareIdentityChange(
    signingFingerprint: string | null,
  ): PreparedIdentityChange;
}

export function createIdentity(
  options: IdentityOptions | undefined,
  identityChanges: IdentityChangePreparation,
  log: (message: string) => void,
  runtimeHooks: IdentityRuntimeHooks = {},
): Identity {
  return new IdentityService(options ?? {}, identityChanges, log, runtimeHooks);
}

class IdentityService implements Identity {
  private readonly listeners = createListenerSet();
  private snapshotValue: IdentitySnapshot;
  private changeRevision = 0;

  constructor(
    options: IdentityOptions,
    private readonly identityChanges: IdentityChangePreparation,
    private readonly log: (message: string) => void,
    private readonly runtimeHooks: IdentityRuntimeHooks,
  ) {
    if (
      options.signingFingerprint &&
      options.rootIdentity &&
      options.signingFingerprint !== options.rootIdentity.signingFingerprint
    ) {
      throw new Error(
        "Root identity fingerprint does not match the provided signing fingerprint.",
      );
    }
    const signingFingerprint =
      options.signingFingerprint ??
      options.rootIdentity?.signingFingerprint ??
      null;
    const encapsulationKeyPair = options.encapsulationKeyPair ?? null;
    const signingKeyPair = options.signingKeyPair ?? null;
    this.snapshotValue = {
      encapsulationKeyPair,
      rootIdentity: deriveRootIdentity({
        encapsulationKeyPair,
        rootIdentity: options.rootIdentity,
        signingFingerprint,
        signingKeyPair,
      }),
      seedPhrase: options.seedPhrase ?? null,
      signingFingerprint,
      signingKeyPair,
    };
    this.identityChanges
      .prepareIdentityChange(this.signingFingerprint)
      .commit();
  }

  get encapsulationKeyPair(): EncapsulationKeyPair | null {
    return this.snapshotValue.encapsulationKeyPair;
  }

  get rootIdentity(): RootPublicIdentity | null {
    return this.snapshotValue.rootIdentity;
  }

  get seedPhrase(): string | null {
    return this.snapshotValue.seedPhrase;
  }

  get signingFingerprint(): string | null {
    return this.snapshotValue.signingFingerprint;
  }

  get signingKeyPair(): SigningKeyPair | null {
    return this.snapshotValue.signingKeyPair;
  }

  get snapshot(): IdentitySnapshot {
    return this.snapshotValue;
  }

  destroy(): void {
    const revision = ++this.changeRevision;
    this.publishSnapshot(
      {
        encapsulationKeyPair: null,
        rootIdentity: null,
        seedPhrase: null,
        signingFingerprint: null,
        signingKeyPair: null,
      },
      revision,
    );
    this.log("Key pair destroyed");
  }

  async discardRootSecrets(): Promise<IdentitySnapshot> {
    const revision = ++this.changeRevision;
    const current = this.snapshotValue;
    const signingFingerprint =
      current.signingFingerprint ??
      current.rootIdentity?.signingFingerprint ??
      (current.signingKeyPair
        ? await toFingerprint(current.signingKeyPair.signingPublicKey)
        : null);
    const rootIdentity = deriveRootIdentity({
      encapsulationKeyPair: current.encapsulationKeyPair,
      rootIdentity: current.rootIdentity,
      signingFingerprint,
      signingKeyPair: current.signingKeyPair,
    });
    if (!rootIdentity || !signingFingerprint) {
      throw new Error("Cannot discard root secrets without a root identity.");
    }
    this.publishSnapshot(
      {
        encapsulationKeyPair: null,
        rootIdentity,
        seedPhrase: null,
        signingFingerprint,
        signingKeyPair: null,
      },
      revision,
    );
    this.log("Root identity secrets discarded");
    return this.snapshot;
  }

  exportKeyPackage(): Promise<IdentityKeyPackage> {
    return createIdentityKeyPackage(this.snapshot);
  }

  async generate(): Promise<IdentityGenerationResult> {
    this.runtimeHooks.assertReadyForGeneration?.();
    const revision = ++this.changeRevision;
    const seedPhrase = createIdentitySeedPhrase();
    const { encapsulationKeyPair, signingKeyPair } =
      generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
    const signingFingerprint = await toFingerprint(
      signingKeyPair.signingPublicKey,
    );
    // Factory failures must happen before persisting or selecting a local root.
    // Root failures leave the prepared store inactive and the identity unchanged.
    this.assertCurrent(revision);
    const prepared =
      this.identityChanges.prepareIdentityChange(signingFingerprint);
    this.assertCurrent(revision, prepared);
    const generationContext = await this.createGenerationContext(
      () => this.changeRevision === revision && prepared.isCurrent(),
    );
    this.publishSnapshot(
      {
        encapsulationKeyPair,
        rootIdentity: {
          encapsulationPublicKey: encapsulationKeyPair.publicKey,
          signingFingerprint,
          signingPublicKey: signingKeyPair.signingPublicKey,
        },
        seedPhrase,
        signingFingerprint,
        signingKeyPair,
      },
      revision,
      prepared,
    );
    this.log("Key pair generated");
    return {
      ...this.snapshot,
      ...generationContext,
    };
  }

  async importKeyPackage(
    keyPackage: IdentityKeyPackage,
  ): Promise<IdentitySnapshot> {
    const revision = ++this.changeRevision;
    const parsed = await parseIdentityKeyPackage(keyPackage);
    this.publishSnapshot(
      {
        encapsulationKeyPair: parsed.encapsulationKeyPair,
        rootIdentity: parsed.rootIdentity,
        seedPhrase:
          parsed.package.version === 1
            ? (parsed.package.seedPhrase ?? null)
            : null,
        signingFingerprint: parsed.package.signingFingerprint,
        signingKeyPair: parsed.signingKeyPair,
      },
      revision,
    );
    this.log("Key package imported");
    return this.snapshot;
  }

  async importSeedPhrase(seedPhrase: string): Promise<IdentitySnapshot> {
    const revision = ++this.changeRevision;
    const derived = generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
    const signingFingerprint = await toFingerprint(
      derived.signingKeyPair.signingPublicKey,
    );
    this.publishSnapshot(
      {
        ...derived,
        rootIdentity: {
          encapsulationPublicKey: derived.encapsulationKeyPair.publicKey,
          signingFingerprint,
          signingPublicKey: derived.signingKeyPair.signingPublicKey,
        },
        signingFingerprint,
      },
      revision,
    );
    this.log("Seed phrase imported");
    return this.snapshot;
  }

  requireSigningKeyPair(operation = "This operation"): SigningKeyPair {
    if (!this.signingKeyPair) {
      throw new Error(`${operation} requires a signing key pair.`);
    }

    return this.signingKeyPair;
  }

  async refreshSigningFingerprint(): Promise<string | null> {
    const revision = this.changeRevision;
    const snapshot = this.snapshot;
    const signingPublicKey =
      snapshot.signingKeyPair?.signingPublicKey ??
      snapshot.rootIdentity?.signingPublicKey ??
      null;
    const signingFingerprint = signingPublicKey
      ? await toFingerprint(signingPublicKey)
      : null;
    if (this.changeRevision !== revision || this.snapshot !== snapshot) {
      return this.signingFingerprint;
    }
    if (
      signingFingerprint === snapshot.signingFingerprint &&
      (signingFingerprint === null || snapshot.rootIdentity !== null)
    ) {
      return signingFingerprint;
    }
    const rootIdentity = deriveRootIdentity({
      encapsulationKeyPair: snapshot.encapsulationKeyPair,
      rootIdentity: snapshot.rootIdentity,
      signingFingerprint,
      signingKeyPair: snapshot.signingKeyPair,
    });
    this.publishSnapshot(
      { ...snapshot, rootIdentity, signingFingerprint },
      revision,
    );
    return signingFingerprint;
  }

  async setDeviceBackedIdentity(
    rootIdentity: RootPublicIdentity,
  ): Promise<IdentitySnapshot> {
    const revision = ++this.changeRevision;
    const signingFingerprint = await toFingerprint(
      rootIdentity.signingPublicKey,
    );
    if (signingFingerprint !== rootIdentity.signingFingerprint) {
      throw new Error(
        "Device-backed root identity fingerprint does not match its signing public key.",
      );
    }
    this.publishSnapshot(
      {
        encapsulationKeyPair: null,
        rootIdentity: { ...rootIdentity, signingFingerprint },
        seedPhrase: null,
        signingFingerprint,
        signingKeyPair: null,
      },
      revision,
    );
    this.log("Device-backed identity loaded");
    return this.snapshot;
  }

  async setKeyPairs(options: {
    encapsulationKeyPair: EncapsulationKeyPair | null;
    rootIdentity?: RootPublicIdentity | null | undefined;
    seedPhrase?: string | null | undefined;
    signingFingerprint?: string | null | undefined;
    signingKeyPair: SigningKeyPair | null;
  }): Promise<IdentitySnapshot> {
    const revision = ++this.changeRevision;
    if (!options.signingKeyPair && options.rootIdentity) {
      const expectedFingerprint = await toFingerprint(
        options.rootIdentity.signingPublicKey,
      );
      if (expectedFingerprint !== options.rootIdentity.signingFingerprint) {
        throw new Error(
          "Device-backed root identity fingerprint does not match its signing public key.",
        );
      }
      if (
        options.signingFingerprint &&
        options.signingFingerprint !== options.rootIdentity.signingFingerprint
      ) {
        throw new Error(
          "Root identity fingerprint does not match the provided signing fingerprint.",
        );
      }
    }
    const signingFingerprint =
      options.signingFingerprint ||
      (options.signingKeyPair
        ? await toFingerprint(options.signingKeyPair.signingPublicKey)
        : (options.rootIdentity?.signingFingerprint ?? null));
    this.publishSnapshot(
      {
        encapsulationKeyPair: options.encapsulationKeyPair,
        rootIdentity: deriveRootIdentity({
          encapsulationKeyPair: options.encapsulationKeyPair,
          rootIdentity: options.rootIdentity,
          signingFingerprint,
          signingKeyPair: options.signingKeyPair,
        }),
        seedPhrase: options.seedPhrase ?? null,
        signingKeyPair: options.signingKeyPair,
        signingFingerprint,
      },
      revision,
    );

    return this.snapshot;
  }

  subscribe = (listener: IdentityListener): (() => void) =>
    this.listeners.subscribe(listener);

  private async createGenerationContext(
    isCurrent: () => boolean,
  ): Promise<IdentityGenerationContext> {
    try {
      const bootstrapLocalRootContainer =
        this.runtimeHooks.bootstrapLocalRootContainer;
      if (!bootstrapLocalRootContainer) {
        throw new Error(
          "identity.generate requires local root container bootstrap.",
        );
      }

      const rootContainer = await bootstrapLocalRootContainer(isCurrent);

      return {
        rootContainerCreated: rootContainer.created,
        rootContainerId: rootContainer.containerId,
        userId: this.runtimeHooks.getUserId?.() ?? null,
      };
    } catch (error: unknown) {
      const message = errorMessage(error);
      this.log(`Root container bootstrap failed: ${message}`);
      throw error;
    }
  }

  private publishSnapshot(
    nextSnapshot: IdentitySnapshot,
    revision: number,
    prepared?: PreparedIdentityChange,
  ): void {
    this.assertCurrent(revision, prepared);
    const previousSnapshot = this.snapshotValue;
    if (
      previousSnapshot.encapsulationKeyPair ===
        nextSnapshot.encapsulationKeyPair &&
      previousSnapshot.rootIdentity === nextSnapshot.rootIdentity &&
      previousSnapshot.seedPhrase === nextSnapshot.seedPhrase &&
      previousSnapshot.signingFingerprint === nextSnapshot.signingFingerprint &&
      previousSnapshot.signingKeyPair === nextSnapshot.signingKeyPair
    ) {
      return;
    }

    const change =
      prepared ??
      this.identityChanges.prepareIdentityChange(
        nextSnapshot.signingFingerprint,
      );
    this.assertCurrent(revision, change);
    change.commit();
    this.snapshotValue = nextSnapshot;
    this.listeners.notify();
  }

  private assertCurrent(
    revision: number,
    prepared?: PreparedIdentityChange,
  ): void {
    if (this.changeRevision !== revision || prepared?.isCurrent() === false) {
      throw new Error("Identity change was superseded.");
    }
  }
}
