import { assertLocalKeyringManifest } from "./manifest";
import { randomBytes } from "./primitives";
import { LOCAL_ROOT_KEY_BYTES } from "./rootKey";
import {
  localKeyringScopeKey,
  localSecretContext,
  normalizeLocalKeyringScope,
} from "./scope";
import {
  createLocalKeyringSession,
  isDisposedLocalKeyringSession,
} from "./session";
import {
  LOCAL_KEYRING_MANIFEST_FORMAT,
  type LocalKeyring,
  type LocalKeyringManifest,
  type LocalKeyringOptions,
  type LocalKeyringScope,
  type LocalKeyringSession,
  type NormalizedLocalKeyringScope,
} from "./types";

type LocalKeyringServiceOptions = Omit<LocalKeyringOptions, "now"> & {
  readonly now: () => Date;
};

class ManifestDeletedDuringMigrationError extends Error {
  constructor() {
    super("Local keyring manifest was deleted during migration.");
    this.name = "ManifestDeletedDuringMigrationError";
  }
}

class LocalKeyringService implements LocalKeyring {
  private readonly sessionOperationsByScopeKey = new Map<
    string,
    Promise<LocalKeyringSession>
  >();
  private closed = false;

  constructor(private readonly options: LocalKeyringServiceOptions) {}

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    // The cache is non-owning: callers may still be using returned sessions,
    // including sessions produced by operations that are currently in flight.
    this.sessionOperationsByScopeKey.clear();
    try {
      this.options.manifestStore.close?.();
    } finally {
      this.options.keystore.close?.();
    }
  }

  async deleteSession(scope: LocalKeyringScope): Promise<void> {
    this.assertOpen();
    const scopeKey = localKeyringScopeKey(scope);
    const currentOperation = this.sessionOperationsByScopeKey.get(scopeKey);
    this.sessionOperationsByScopeKey.delete(scopeKey);
    const currentSession = await currentOperation?.catch(() => null);
    currentSession?.dispose();
    let existingManifest: LocalKeyringManifest | null = null;
    try {
      existingManifest = await this.options.manifestStore.loadManifest(scope);
    } catch {
      // Corrupt manifests must still be deletable so callers can recover.
      existingManifest = null;
    }
    await this.options.manifestStore.deleteManifest(scope);
    await this.options.keystore.deleteWrappingKey(scope);
    if (
      existingManifest &&
      this.options.keystore.needsRewrap?.(existingManifest.rootKeyEnvelope)
    ) {
      await this.options.keystore
        .cleanupMigratedWrappingKey?.(scope, existingManifest.rootKeyEnvelope)
        .catch(() => undefined);
    }
  }

  async getOrCreateSession(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringSession> {
    this.assertOpen();
    const scopeKey = localKeyringScopeKey(scope);
    const currentOperation = this.sessionOperationsByScopeKey.get(scopeKey);
    if (currentOperation) {
      const session = await currentOperation;
      if (!isDisposedLocalKeyringSession(session)) {
        return session;
      }

      if (this.sessionOperationsByScopeKey.get(scopeKey) === currentOperation) {
        this.sessionOperationsByScopeKey.delete(scopeKey);
      }
      return this.getOrCreateSession(scope);
    }

    const operation = this.loadOrCreateSession(scope);
    this.sessionOperationsByScopeKey.set(scopeKey, operation);
    try {
      return await operation;
    } catch (error) {
      if (this.sessionOperationsByScopeKey.get(scopeKey) === operation) {
        this.sessionOperationsByScopeKey.delete(scopeKey);
      }
      throw error;
    }
  }

  async loadSession(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringSession | null> {
    this.assertOpen();
    const manifest = await this.options.manifestStore.loadManifest(scope);
    if (!manifest) {
      return null;
    }

    return this.openSession(manifest);
  }

  private async loadOrCreateSession(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringSession> {
    return (
      (await this.loadSession(scope)) ??
      this.createSession(normalizeLocalKeyringScope(scope))
    );
  }

  private async createSession(
    scope: NormalizedLocalKeyringScope,
  ): Promise<LocalKeyringSession> {
    const rootKey = randomBytes(LOCAL_ROOT_KEY_BYTES);
    let createdManifest: LocalKeyringManifest;
    try {
      const handle = await this.options.keystore.getOrCreateWrappingKey(scope);
      const now = this.options.now().toISOString();
      const manifest: LocalKeyringManifest = {
        createdAt: now,
        format: LOCAL_KEYRING_MANIFEST_FORMAT,
        rootKeyEnvelope: await this.options.keystore.wrapSecret({
          context: localSecretContext(scope, "account-root"),
          handle,
          plaintext: rootKey,
        }),
        scope,
        updatedAt: now,
        version: 1,
      };
      if (this.options.manifestStore.createManifestIfAbsent) {
        const result =
          await this.options.manifestStore.createManifestIfAbsent(manifest);
        if (!result.created) {
          rootKey.fill(0);
          return await this.openSession(result.manifest);
        }
        createdManifest = result.manifest;
      } else {
        await this.options.manifestStore.saveManifest(manifest);
        createdManifest = manifest;
      }
    } catch (error) {
      rootKey.fill(0);
      throw error;
    }
    return createLocalKeyringSession({ manifest: createdManifest, rootKey });
  }

  private async openSession(
    manifest: LocalKeyringManifest,
  ): Promise<LocalKeyringSession> {
    assertLocalKeyringManifest(manifest);
    const needsMigration =
      this.options.keystore.needsRewrap?.(manifest.rootKeyEnvelope) === true;
    let activeManifest = manifest;
    let rootKey: Uint8Array<ArrayBuffer>;
    try {
      rootKey = await this.options.keystore.unwrapSecret({
        context: localSecretContext(manifest.scope, "account-root"),
        envelope: manifest.rootKeyEnvelope,
      });
    } catch (error) {
      if (!needsMigration) {
        throw error;
      }
      // Another concurrent keyring instance may have just migrated this
      // manifest and deleted the superseded legacy wrapping key. Reload once
      // and retry if the persisted manifest has already moved off the legacy
      // provider.
      const latest = await this.options.manifestStore.loadManifest(
        manifest.scope,
      );
      if (
        !latest ||
        this.options.keystore.needsRewrap?.(latest.rootKeyEnvelope) === true
      ) {
        throw error;
      }
      assertLocalKeyringManifest(latest);
      activeManifest = latest;
      rootKey = await this.options.keystore.unwrapSecret({
        context: localSecretContext(latest.scope, "account-root"),
        envelope: latest.rootKeyEnvelope,
      });
      return createLocalKeyringSession({ manifest: activeManifest, rootKey });
    }

    if (needsMigration) {
      try {
        activeManifest = await this.migrateManifest(manifest, rootKey);
      } catch (error) {
        if (error instanceof ManifestDeletedDuringMigrationError) {
          rootKey.fill(0);
          throw error;
        }
        // The legacy key already unwrapped `rootKey`; treat re-wrap onto the
        // new keystore as best-effort so a temporarily locked or misbehaving
        // OS keychain never locks an upgraded user out of existing data. The
        // legacy manifest and key remain intact and migration retries next open.
        console.warn(
          "local-keyring: deferred manifest migration after rewrap failure; keeping legacy manifest",
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return createLocalKeyringSession({ manifest: activeManifest, rootKey });
  }

  private async migrateManifest(
    manifest: LocalKeyringManifest,
    rootKey: Uint8Array<ArrayBuffer>,
  ): Promise<LocalKeyringManifest> {
    const handle = await this.options.keystore.getOrCreateWrappingKey(
      manifest.scope,
    );
    const migratedManifest: LocalKeyringManifest = {
      ...manifest,
      rootKeyEnvelope: await this.options.keystore.wrapSecret({
        context: localSecretContext(manifest.scope, "account-root"),
        handle,
        plaintext: rootKey,
      }),
      updatedAt: this.options.now().toISOString(),
    };
    // Best-effort check before saving so an already-committed concurrent
    // setPinCode/clearPinCode rewrap is not overwritten, and a concurrently
    // deleted manifest fails instead of returning a zombie session.
    const current = await this.options.manifestStore.loadManifest(
      manifest.scope,
    );
    if (!current) {
      throw new ManifestDeletedDuringMigrationError();
    }
    if (
      current.rootKeyEnvelope.provider !== manifest.rootKeyEnvelope.provider ||
      current.rootKeyEnvelope.keyId !== manifest.rootKeyEnvelope.keyId ||
      current.rootKeyEnvelope.ciphertext !== manifest.rootKeyEnvelope.ciphertext
    ) {
      return current;
    }
    await this.options.manifestStore.saveManifest(migratedManifest);
    await this.options.keystore
      .cleanupMigratedWrappingKey?.(manifest.scope, manifest.rootKeyEnvelope)
      .catch(() => undefined);
    return migratedManifest;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Local keyring is closed.");
    }
  }
}

export function createLocalKeyring(options: LocalKeyringOptions): LocalKeyring {
  return new LocalKeyringService({
    ...options,
    now: options.now ?? (() => new Date()),
  });
}
