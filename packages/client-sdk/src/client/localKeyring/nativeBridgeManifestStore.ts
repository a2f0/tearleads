import {
  parseLocalKeyringManifest,
  serializeLocalKeyringManifest,
} from "./manifest";
import { localKeyringScopeKey } from "./scope";
import type {
  LocalKeyringManifest,
  LocalKeyringManifestStore,
  LocalKeyringScope,
} from "./types";

const MANIFEST_SCOPE_HASH_PREFIX = "tearleads.local-keyring-manifest.v1.";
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
  if (typeof response !== "object" || response === null) {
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

class NativeBridgeLocalKeyringManifestStore
  implements LocalKeyringManifestStore
{
  private closed = false;
  private readonly closedMessage: string;
  private readonly storeLabel: string;
  private readonly transport: NativeBridgeManifestTransport;

  constructor(options: NativeBridgeLocalKeyringManifestStoreOptions) {
    this.transport = options.transport;
    const label = options.storeLabel?.trim();
    this.storeLabel = label && label.length > 0 ? label : "Native";
    this.closedMessage = `${this.storeLabel} local keyring manifest store is closed.`;
  }

  close(): void {
    this.closed = true;
  }

  async createManifestIfAbsent(manifest: LocalKeyringManifest): Promise<{
    readonly created: boolean;
    readonly manifest: LocalKeyringManifest;
  }> {
    this.assertNotClosed();
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await localKeyringManifestScopeHash(manifest.scope);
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
    this.assertNotClosed();
    await this.transport.delete(scopeHash);
  }

  async loadManifest(
    scope: LocalKeyringScope,
  ): Promise<LocalKeyringManifest | null> {
    this.assertNotClosed();
    const scopeHash = await localKeyringManifestScopeHash(scope);
    this.assertNotClosed();
    const existingNative = parseManifestLoadResponse(
      await this.transport.load(scopeHash),
      this.storeLabel,
    );
    if (existingNative === null) {
      return null;
    }
    return parseScopedManifest(existingNative, scope);
  }

  async saveManifest(manifest: LocalKeyringManifest): Promise<void> {
    this.assertNotClosed();
    const manifestJson = serializeLocalKeyringManifest(manifest);
    const scopeHash = await localKeyringManifestScopeHash(manifest.scope);
    this.assertNotClosed();
    await this.transport.save({ manifestJson, scopeHash });
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new Error(this.closedMessage);
    }
  }
}

/**
 * Host-backed {@link LocalKeyringManifestStore} persisted in native app storage
 * via a {@link NativeBridgeManifestTransport}.
 */
export function createNativeBridgeLocalKeyringManifestStore(
  options: NativeBridgeLocalKeyringManifestStoreOptions,
): LocalKeyringManifestStore {
  return new NativeBridgeLocalKeyringManifestStore(options);
}
