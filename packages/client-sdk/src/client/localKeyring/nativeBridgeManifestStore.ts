import { createBrowserLocalKeyringManifestStore } from "./browser";
import {
  parseLocalKeyringManifest,
  serializeLocalKeyringManifest,
} from "./manifest";
import {
  INITIAL_LEGACY_MANIFEST_BACKING_STATE,
  type LegacyManifestBackingState,
  transitionLegacyManifestBackingState,
} from "./nativeBridgeManifestStoreState";
import { localKeyringScopeKey } from "./scope";
import type {
  LocalKeyringManifest,
  LocalKeyringManifestStore,
  LocalKeyringScope,
} from "./types";

const MANIFEST_SCOPE_HASH_PREFIX = "tearleads.local-keyring-manifest.v1.";
const DEFAULT_LEGACY_CLEANUP_TIMEOUT_MS = 1_500;
const TEXT_ENCODER = new TextEncoder();

export interface NativeBridgeManifestCreateResult {
  readonly created: boolean;
  readonly manifestJson: string;
}

/**
 * Host-supplied native bridge operations for persisting encrypted local keyring
 * JSON manifests outside WebView origin storage (`Application Support` on iOS,
 * `noBackupFilesDir` on Android, `Utils.paths.userData/native-keyring` on
 * Electrobun desktop).
 */
export interface NativeBridgeManifestTransport {
  createIfAbsent(input: {
    readonly manifestJson: string;
    readonly scopeHash: string;
  }): Promise<unknown>;
  delete(scopeHash: string): Promise<void>;
  load(scopeHash: string): Promise<unknown>;
  save(input: {
    readonly manifestJson: string;
    readonly scopeHash: string;
  }): Promise<void>;
}

export interface NativeBridgeLocalKeyringManifestStoreOptions {
  /**
   * Optional override for lazy legacy WebView manifest migration (used in tests
   * or custom shells). When omitted, lazily instantiates the browser IndexedDB /
   * localStorage manifest store only when needed.
   */
  readonly createLegacyManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  /**
   * Maximum milliseconds best-effort legacy WebView cleanup (after save,
   * migration, or native-hit retry) waits before continuing (default 1500ms).
   */
  readonly legacyCleanupTimeoutMs?: number | undefined;
  /** Human-readable store label used in closed-store errors. */
  readonly storeLabel?: string | undefined;
  readonly transport: NativeBridgeManifestTransport;
}

/**
 * Computes the deterministic 64-character lowercase hex SHA-256 scope hash used
 * to name native local keyring manifest files outside WebView origin storage.
 */
export async function localKeyringManifestScopeHash(
  scope: LocalKeyringScope,
): Promise<string> {
  const encoded = TEXT_ENCODER.encode(
    `${MANIFEST_SCOPE_HASH_PREFIX}${localKeyringScopeKey(scope)}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function parseScopedManifest(
  rawJson: string,
  expectedScope: LocalKeyringScope,
): LocalKeyringManifest {
  const parsed = parseLocalKeyringManifest(rawJson);
  if (
    localKeyringScopeKey(parsed.scope) !== localKeyringScopeKey(expectedScope)
  ) {
    throw new Error(
      "Native local keyring manifest scope does not match requested scope.",
    );
  }
  return parsed;
}

function parseManifestLoadResponse(
  response: unknown,
  label: string,
): string | null {
  if (response === null || response === undefined) {
    return null;
  }
  if (typeof response === "string") {
    if (response.length === 0) {
      throw new Error(`Malformed ${label} manifestLoad manifestJson field.`);
    }
    return response;
  }
  if (typeof response !== "object") {
    throw new Error(`Malformed ${label} manifestLoad response.`);
  }
  const raw = Reflect.get(response, "manifestJson");
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Malformed ${label} manifestLoad manifestJson field.`);
  }
  return raw;
}

function parseManifestCreateIfAbsentResponse(
  response: unknown,
  label: string,
): NativeBridgeManifestCreateResult {
  if (typeof response !== "object" || response === null) {
    throw new Error(`Malformed ${label} manifestCreateIfAbsent response.`);
  }
  const created = Reflect.get(response, "created");
  const manifestJson = Reflect.get(response, "manifestJson");
  if (typeof created !== "boolean") {
    throw new Error(`Malformed ${label} manifestCreateIfAbsent created flag.`);
  }
  if (typeof manifestJson !== "string" || manifestJson.length === 0) {
    throw new Error(
      `Malformed ${label} manifestCreateIfAbsent manifestJson field.`,
    );
  }
  return { created, manifestJson };
}

function hasDefaultBrowserManifestBacking(): boolean {
  return (
    typeof globalThis.indexedDB !== "undefined" ||
    typeof globalThis.localStorage !== "undefined"
  );
}

async function runWithTimeout(
  work: () => Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

class NativeBridgeLocalKeyringManifestStore
  implements LocalKeyringManifestStore
{
  private legacyState: LegacyManifestBackingState =
    INITIAL_LEGACY_MANIFEST_BACKING_STATE;
  private readonly attemptedLegacyCleanupScopes = new Set<string>();
  private readonly closedMessage: string;
  private readonly createLegacyManifestStore:
    | (() => LocalKeyringManifestStore)
    | undefined;
  private readonly legacyCleanupTimeoutMs: number;
  private readonly storeLabel: string;
  private readonly transport: NativeBridgeManifestTransport;

  constructor(options: NativeBridgeLocalKeyringManifestStoreOptions) {
    this.transport = options.transport;
    this.createLegacyManifestStore = options.createLegacyManifestStore;
    const label = options.storeLabel?.trim();
    this.storeLabel = label && label.length > 0 ? label : "Native";
    this.closedMessage = `${this.storeLabel} local keyring manifest store is closed.`;
    const timeout = options.legacyCleanupTimeoutMs;
    this.legacyCleanupTimeoutMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0
        ? timeout
        : DEFAULT_LEGACY_CLEANUP_TIMEOUT_MS;
  }

  close(): void {
    const transition = transitionLegacyManifestBackingState(this.legacyState, {
      type: "close",
    });
    this.legacyState = transition.state;
    transition.closeStore?.close?.();
  }

  async createManifestIfAbsent(manifest: LocalKeyringManifest): Promise<{
    readonly created: boolean;
    readonly manifest: LocalKeyringManifest;
  }> {
    this.assertNotClosed();
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await localKeyringManifestScopeHash(manifest.scope);

    const existingNative = parseManifestLoadResponse(
      await this.transport.load(scopeHash),
      this.storeLabel,
    );
    if (existingNative !== null) {
      const parsed = parseScopedManifest(existingNative, manifest.scope);
      this.scheduleLegacyCleanupOnce(manifest.scope, scopeHash);
      return { created: false, manifest: parsed };
    }

    this.assertNotClosed();
    const migrated = await this.migrateLegacyIfPresent(
      manifest.scope,
      scopeHash,
    );
    if (migrated !== null) {
      return { created: false, manifest: migrated };
    }

    this.assertNotClosed();
    const response = parseManifestCreateIfAbsentResponse(
      await this.transport.createIfAbsent({
        manifestJson,
        scopeHash,
      }),
      this.storeLabel,
    );
    return {
      created: response.created,
      manifest: parseScopedManifest(response.manifestJson, manifest.scope),
    };
  }

  async deleteManifest(scope: LocalKeyringScope): Promise<void> {
    this.assertNotClosed();
    const scopeHash = await localKeyringManifestScopeHash(scope);
    // Delete the legacy WebView copy first and propagate errors so a failed
    // legacy delete cannot silently resurrect a stale manifest after the
    // wrapping key has already been removed.
    const legacy = this.getLegacyStore();
    if (legacy) {
      await legacy.deleteManifest(scope);
      this.attemptedLegacyCleanupScopes.add(scopeHash);
    }
    this.assertNotClosed();
    await this.transport.delete(scopeHash);
  }

  async loadManifest(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringManifest | null> {
    this.assertNotClosed();
    const scopeHash = await localKeyringManifestScopeHash(scope);
    const existingNative = parseManifestLoadResponse(
      await this.transport.load(scopeHash),
      this.storeLabel,
    );
    if (existingNative !== null) {
      const parsed = parseScopedManifest(existingNative, scope);
      this.scheduleLegacyCleanupOnce(scope, scopeHash);
      return parsed;
    }
    this.assertNotClosed();
    return this.migrateLegacyIfPresent(scope, scopeHash);
  }

  async saveManifest(manifest: LocalKeyringManifest): Promise<void> {
    this.assertNotClosed();
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await localKeyringManifestScopeHash(manifest.scope);
    await this.transport.save({ manifestJson, scopeHash });
    await this.deleteLegacyBestEffort(manifest.scope, scopeHash);
  }

  private assertNotClosed(): void {
    if (this.legacyState.status === "closed") {
      throw new Error(this.closedMessage);
    }
  }

  private getLegacyStore(): LocalKeyringManifestStore | null {
    if (this.legacyState.status === "open") {
      return this.legacyState.store;
    }
    if (
      this.legacyState.status === "closed" ||
      this.legacyState.status === "unavailable"
    ) {
      return null;
    }
    if (
      !this.createLegacyManifestStore &&
      !hasDefaultBrowserManifestBacking()
    ) {
      this.legacyState = transitionLegacyManifestBackingState(
        this.legacyState,
        { type: "mark-unavailable" },
      ).state;
      return null;
    }
    const created = this.createLegacyManifestStore
      ? this.createLegacyManifestStore()
      : createBrowserLocalKeyringManifestStore();
    const transition = transitionLegacyManifestBackingState(this.legacyState, {
      store: created,
      type: "open",
    });
    this.legacyState = transition.state;
    transition.closeStore?.close?.();
    return this.legacyState.status === "open" ? this.legacyState.store : null;
  }

  private scheduleLegacyCleanupOnce(
    scope: LocalKeyringScope,
    scopeHash: string,
  ): void {
    if (
      this.legacyState.status === "closed" ||
      this.legacyState.status === "unavailable" ||
      this.attemptedLegacyCleanupScopes.has(scopeHash)
    ) {
      return;
    }
    this.attemptedLegacyCleanupScopes.add(scopeHash);
    void this.deleteLegacyBestEffort(scope, scopeHash);
  }

  private async deleteLegacyBestEffort(
    scope: LocalKeyringScope,
    scopeHash: string,
  ): Promise<void> {
    if (this.legacyState.status === "closed") {
      return;
    }
    let legacy: LocalKeyringManifestStore | null;
    try {
      legacy = this.getLegacyStore();
    } catch {
      return;
    }
    if (!legacy) {
      return;
    }
    const succeeded = await runWithTimeout(
      () => legacy.deleteManifest(scope),
      this.legacyCleanupTimeoutMs,
    );
    if (succeeded) {
      this.attemptedLegacyCleanupScopes.add(scopeHash);
    }
  }

  private async migrateLegacyIfPresent(
    scope: LocalKeyringScope,
    scopeHash: string,
  ): Promise<LocalKeyringManifest | null> {
    const legacy = this.getLegacyStore();
    if (!legacy) {
      return null;
    }
    const legacyManifest = await legacy.loadManifest(scope);
    if (!legacyManifest) {
      this.assertNotClosed();
      // A sibling store instance may have migrated this scope to native and
      // deleted the legacy copy between our initial load and this read.
      const racedNative = parseManifestLoadResponse(
        await this.transport.load(scopeHash),
        this.storeLabel,
      );
      if (racedNative !== null) {
        return parseScopedManifest(racedNative, scope);
      }
      this.attemptedLegacyCleanupScopes.add(scopeHash);
      return null;
    }
    this.assertNotClosed();
    const serialized = serializeLocalKeyringManifest(legacyManifest);
    const created = parseManifestCreateIfAbsentResponse(
      await this.transport.createIfAbsent({
        manifestJson: serialized,
        scopeHash,
      }),
      this.storeLabel,
    );
    const winningManifest = parseScopedManifest(created.manifestJson, scope);
    await this.deleteLegacyBestEffort(scope, scopeHash);
    return winningManifest;
  }
}

/**
 * Host-backed {@link LocalKeyringManifestStore} persisted in native app storage
 * via a {@link NativeBridgeManifestTransport}.
 *
 * Pre-existing WebView IndexedDB / localStorage manifests are migrated lazily
 * on first read or creation via atomic `createIfAbsent` and then cleaned up
 * from the legacy store so WebView origin eviction can no longer lose local
 * keyring manifests.
 */
export function createNativeBridgeLocalKeyringManifestStore(
  options: NativeBridgeLocalKeyringManifestStoreOptions,
): LocalKeyringManifestStore {
  return new NativeBridgeLocalKeyringManifestStore(options);
}
