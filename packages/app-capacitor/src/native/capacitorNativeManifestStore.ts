import {
  createBrowserLocalKeyringManifestStore,
  type LocalKeyringManifest,
  type LocalKeyringManifestStore,
  type LocalKeyringScope,
  localKeyringScopeKey,
  parseLocalKeyringManifest,
  serializeLocalKeyringManifest,
} from "@tearleads/client-sdk";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

const MANIFEST_SCOPE_HASH_PREFIX = "tearleads.local-keyring-manifest.v1.";
const TEXT_ENCODER = new TextEncoder();

export type CapacitorNativeManifestPlugin = Pick<
  TearleadsEnginePlugin,
  "manifestCreateIfAbsent" | "manifestDelete" | "manifestLoad" | "manifestSave"
>;

export interface CapacitorNativeManifestStoreOptions {
  /**
   * Optional override for lazy legacy WebView manifest migration (used in tests
   * or custom shells). When omitted, lazily instantiates the browser IndexedDB /
   * localStorage manifest store only if a native manifest is not yet present.
   */
  readonly createLegacyManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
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

class CapacitorNativeLocalKeyringManifestStore
  implements LocalKeyringManifestStore
{
  private legacyStore: LocalKeyringManifestStore | null = null;
  private legacyCheckedUnavailable = false;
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
  }

  close(): void {
    const store = this.legacyStore;
    this.legacyStore = null;
    store?.close?.();
  }

  async createManifestIfAbsent(manifest: LocalKeyringManifest): Promise<{
    readonly created: boolean;
    readonly manifest: LocalKeyringManifest;
  }> {
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await capacitorManifestScopeHash(manifest.scope);

    const existingNative = readManifestLoadJson(
      await this.plugin.manifestLoad({ scopeHash }),
    );
    if (existingNative !== null) {
      return {
        created: false,
        manifest: parseScopedManifest(existingNative, manifest.scope),
      };
    }

    const migrated = await this.migrateLegacyIfPresent(
      manifest.scope,
      scopeHash,
    );
    if (migrated !== null) {
      return { created: false, manifest: migrated };
    }

    const response = readManifestCreateIfAbsentResponse(
      await this.plugin.manifestCreateIfAbsent({ manifestJson, scopeHash }),
    );
    return {
      created: response.created,
      manifest: parseScopedManifest(response.manifestJson, manifest.scope),
    };
  }

  async deleteManifest(scope: LocalKeyringScope): Promise<void> {
    const scopeHash = await capacitorManifestScopeHash(scope);
    await this.plugin.manifestDelete({ scopeHash });
    await this.deleteLegacyBestEffort(scope);
  }

  async loadManifest(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringManifest | null> {
    const scopeHash = await capacitorManifestScopeHash(scope);
    const existingNative = readManifestLoadJson(
      await this.plugin.manifestLoad({ scopeHash }),
    );
    if (existingNative !== null) {
      return parseScopedManifest(existingNative, scope);
    }
    return this.migrateLegacyIfPresent(scope, scopeHash);
  }

  async saveManifest(manifest: LocalKeyringManifest): Promise<void> {
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await capacitorManifestScopeHash(manifest.scope);
    await this.plugin.manifestSave({ manifestJson, scopeHash });
    await this.deleteLegacyBestEffort(manifest.scope);
  }

  private getLegacyStore(): LocalKeyringManifestStore | null {
    if (this.legacyStore) {
      return this.legacyStore;
    }
    if (this.legacyCheckedUnavailable) {
      return null;
    }
    if (this.createLegacyManifestStore) {
      this.legacyStore = this.createLegacyManifestStore();
      return this.legacyStore;
    }
    if (!hasDefaultBrowserManifestBacking()) {
      this.legacyCheckedUnavailable = true;
      return null;
    }
    this.legacyStore = createBrowserLocalKeyringManifestStore();
    return this.legacyStore;
  }

  private async deleteLegacyBestEffort(
    scope: LocalKeyringScope,
  ): Promise<void> {
    try {
      const legacy = this.getLegacyStore();
      if (!legacy) {
        return;
      }
      await legacy.deleteManifest(scope);
    } catch {
      // Best-effort legacy cleanup must never block native persistence.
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
      return null;
    }
    const serialized = serializeLocalKeyringManifest(legacyManifest);
    const created = readManifestCreateIfAbsentResponse(
      await this.plugin.manifestCreateIfAbsent({
        manifestJson: serialized,
        scopeHash,
      }),
    );
    const winningManifest = parseScopedManifest(created.manifestJson, scope);
    await this.deleteLegacyBestEffort(scope);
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
 * cleaned up best-effort from the legacy store so WebView origin eviction can
 * no longer lose local keyring manifests.
 */
export function createCapacitorNativeLocalKeyringManifestStore(
  plugin: CapacitorNativeManifestPlugin,
  options?: CapacitorNativeManifestStoreOptions,
): LocalKeyringManifestStore {
  return new CapacitorNativeLocalKeyringManifestStore(plugin, options);
}
