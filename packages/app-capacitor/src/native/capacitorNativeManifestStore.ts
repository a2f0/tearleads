import {
  createBrowserLocalKeyringManifestStore,
  type LocalKeyringManifest,
  type LocalKeyringManifestStore,
  type LocalKeyringScope,
  localKeyringScopeKey,
  parseLocalKeyringManifest,
  serializeLocalKeyringManifest,
} from "@tearleads/client-sdk";
import {
  INITIAL_LEGACY_MANIFEST_BACKING_STATE,
  type LegacyManifestBackingState,
  transitionLegacyManifestBackingState,
} from "./capacitorNativeManifestStoreState";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

const MANIFEST_SCOPE_HASH_PREFIX = "tearleads.local-keyring-manifest.v1.";
const DEFAULT_LEGACY_CLEANUP_TIMEOUT_MS = 1_500;
const CLOSED_STORE_MESSAGE =
  "Capacitor native local keyring manifest store is closed.";
const TEXT_ENCODER = new TextEncoder();

export type CapacitorNativeManifestPlugin = Pick<
  TearleadsEnginePlugin,
  "manifestCreateIfAbsent" | "manifestDelete" | "manifestLoad" | "manifestSave"
>;

export interface CapacitorNativeManifestStoreOptions {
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
}

export async function capacitorManifestScopeHash(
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

function readManifestLoadJson(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    throw new Error("Malformed Capacitor manifestLoad response.");
  }
  const raw = Reflect.get(response, "manifestJson");
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Malformed Capacitor manifestLoad manifestJson field.");
  }
  return raw;
}

function readManifestCreateIfAbsentResponse(response: unknown): {
  readonly created: boolean;
  readonly manifestJson: string;
} {
  if (typeof response !== "object" || response === null) {
    throw new Error("Malformed Capacitor manifestCreateIfAbsent response.");
  }
  const created = Reflect.get(response, "created");
  const manifestJson = Reflect.get(response, "manifestJson");
  if (typeof created !== "boolean") {
    throw new Error("Malformed Capacitor manifestCreateIfAbsent created flag.");
  }
  if (typeof manifestJson !== "string" || manifestJson.length === 0) {
    throw new Error(
      "Malformed Capacitor manifestCreateIfAbsent manifestJson field.",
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

class CapacitorNativeLocalKeyringManifestStore
  implements LocalKeyringManifestStore
{
  private legacyState: LegacyManifestBackingState =
    INITIAL_LEGACY_MANIFEST_BACKING_STATE;
  private readonly attemptedLegacyCleanupScopes = new Set<string>();
  private readonly legacyCleanupTimeoutMs: number;
  private readonly plugin: CapacitorNativeManifestPlugin;
  private readonly createLegacyManifestStore:
    | (() => LocalKeyringManifestStore)
    | undefined;

  constructor(
    plugin: CapacitorNativeManifestPlugin,
    options?: CapacitorNativeManifestStoreOptions,
  ) {
    this.plugin = plugin;
    this.createLegacyManifestStore = options?.createLegacyManifestStore;
    const timeout = options?.legacyCleanupTimeoutMs;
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
    const scopeHash = await capacitorManifestScopeHash(manifest.scope);

    const existingNative = readManifestLoadJson(
      await this.plugin.manifestLoad({ scopeHash }),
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
    const response = readManifestCreateIfAbsentResponse(
      await this.plugin.manifestCreateIfAbsent({ manifestJson, scopeHash }),
    );
    return {
      created: response.created,
      manifest: parseScopedManifest(response.manifestJson, manifest.scope),
    };
  }

  async deleteManifest(scope: LocalKeyringScope): Promise<void> {
    this.assertNotClosed();
    const scopeHash = await capacitorManifestScopeHash(scope);
    // Delete the legacy WebView copy first and propagate errors so a failed
    // legacy delete cannot silently resurrect a stale manifest after the
    // wrapping key has already been removed.
    const legacy = this.getLegacyStore();
    if (legacy) {
      await legacy.deleteManifest(scope);
      this.attemptedLegacyCleanupScopes.add(scopeHash);
    }
    this.assertNotClosed();
    await this.plugin.manifestDelete({ scopeHash });
  }

  async loadManifest(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringManifest | null> {
    this.assertNotClosed();
    const scopeHash = await capacitorManifestScopeHash(scope);
    const existingNative = readManifestLoadJson(
      await this.plugin.manifestLoad({ scopeHash }),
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
    const scopeHash = await capacitorManifestScopeHash(manifest.scope);
    await this.plugin.manifestSave({ manifestJson, scopeHash });
    await this.deleteLegacyBestEffort(manifest.scope, scopeHash);
  }

  private assertNotClosed(): void {
    if (this.legacyState.status === "closed") {
      throw new Error(CLOSED_STORE_MESSAGE);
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
      // deleted the legacy copy between our initial manifestLoad and this read.
      const racedNative = readManifestLoadJson(
        await this.plugin.manifestLoad({ scopeHash }),
      );
      if (racedNative !== null) {
        return parseScopedManifest(racedNative, scope);
      }
      this.attemptedLegacyCleanupScopes.add(scopeHash);
      return null;
    }
    this.assertNotClosed();
    const serialized = serializeLocalKeyringManifest(legacyManifest);
    const created = readManifestCreateIfAbsentResponse(
      await this.plugin.manifestCreateIfAbsent({
        manifestJson: serialized,
        scopeHash,
      }),
    );
    const winningManifest = parseScopedManifest(created.manifestJson, scope);
    await this.deleteLegacyBestEffort(scope, scopeHash);
    return winningManifest;
  }
}

/**
 * Capacitor {@link LocalKeyringManifestStore} persisted in native app storage
 * (`Application Support/tearleads/keyring/` on iOS,
 * `noBackupFilesDir/tearleads/keyring/` on Android) via `TearleadsEngine`.
 *
 * Pre-existing WebView IndexedDB / localStorage manifests are migrated lazily
 * on first read or creation via atomic `manifestCreateIfAbsent` and then
 * cleaned up from the legacy store so WebView origin eviction can no longer
 * lose local keyring manifests.
 */
export function createCapacitorNativeLocalKeyringManifestStore(
  plugin: CapacitorNativeManifestPlugin,
  options?: CapacitorNativeManifestStoreOptions,
): LocalKeyringManifestStore {
  return new CapacitorNativeLocalKeyringManifestStore(plugin, options);
}
