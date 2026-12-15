import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmBlobStore } from "@tearleads/core/engine-wasm";
import { createEngineWasmHost } from "@tearleads/core/engine-wasm";
import {
  createBunSqliteAdapter,
  readEnrolledDeviceCryptoFromDb,
} from "./engineDeviceDb";
import {
  isSessionRefreshRequiredResponse,
  refreshAuthSessionToken,
} from "./engineDeviceSessionRefresh";
import {
  bindEngineRenewalShell,
  flushEngineSyncControl,
  foregroundLoginCountByClient,
  installedSyncStateByClient,
  renewalPromiseByClient,
  renewalShellByClient,
  runWithEngineForegroundLogin,
  setEngineSyncOnline,
  syncLiveEngineCredentials,
  waitForDiscoveryQuiet,
  waitForEngineIdle,
} from "./engineDeviceSyncControl";
import type { EngineDeviceStorage } from "./engineDeviceTypes";
import {
  createForgeryInterceptorState,
  maybeForgeSyncRequestBody,
  recordGroupPolicyResponseForForgery,
  recordProjectionResponseForForgery,
} from "./forgeOutgoingUpdate";
import type { DeviceTransport } from "./transport";

export {
  type BunExecSql,
  createBunExecSql,
  forgeQueuedUpdateSpansInDb,
  readEnrolledDeviceCryptoFromDb,
  readFailedDocumentLanesFromDb,
  readSecurityIncidentsFromDb,
  readUserEncryptionSecretKeysFromDb,
  readVoidedUpdateErrorsFromDb,
} from "./engineDeviceDb";
export type { EngineDeviceStorage } from "./engineDeviceTypes";
export {
  bindEngineRenewalShell,
  flushEngineSyncControl,
  runWithEngineForegroundLogin,
  setEngineSyncOnline,
  syncLiveEngineCredentials,
  waitForDiscoveryQuiet,
  waitForEngineIdle,
};

const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

let cachedWasmModule: WebAssembly.Module | null = null;

async function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    const bytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    cachedWasmModule = new WebAssembly.Module(bytes);
  }
  return cachedWasmModule;
}

function toArrayBufferBytes(bytes: Uint8Array): BlobBytes {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export async function exportDeviceBackupBytes(
  engine: EngineClient,
  databaseId: string,
  signingFingerprint: string | null,
  password: string | undefined,
  onUnexpected: () => Error,
): Promise<Uint8Array> {
  const result = await engine.dispatch({
    method: "exportBackup",
    options: {
      databaseId,
      includeBlobs: true,
      ...(password
        ? { kdfIterations: 10_000, password }
        : { allowUnencrypted: true }),
      ...(signingFingerprint ? { signingFingerprint } : {}),
    },
  });
  if (result.kind !== "backupExported") {
    throw onUnexpected();
  }
  return result.result.bytes;
}

export async function restoreDeviceBackupBytes(
  engine: EngineClient,
  origin: string,
  bytes: Uint8Array,
  password?: string,
): Promise<void> {
  await engine.dispatch({
    archiveBytes: bytes,
    method: "restoreBackup",
    options: {
      ...(password ? { password } : { allowUnencrypted: true }),
      trustDomain: origin,
    },
  });
}

export function createEngineBackedBlobStore(client: EngineClient): BlobStore {
  const readBytes = async (storageKey: string): Promise<BlobBytes | null> => {
    const response = await client.dispatch({
      method: "readBlob",
      storageKey,
    });
    if (response.kind !== "blobRead" || !response.bytes) {
      return null;
    }
    return toArrayBufferBytes(response.bytes);
  };
  return {
    async deleteBytes(storageKey, assertCurrent) {
      assertCurrent?.();
      await client.dispatch({ method: "deleteBlob", storageKey });
    },
    async openByteSource(storageKey): Promise<BlobByteSource | null> {
      const bytes = await readBytes(storageKey);
      if (!bytes) return null;
      return {
        byteLength: bytes.byteLength,
        read: async (offset, length) =>
          toArrayBufferBytes(bytes.subarray(offset, offset + length)),
      };
    },
    readBytes,
    async writeByteSource(storageKey, source, assertCurrent) {
      const bytes = await source.read(0, source.byteLength);
      assertCurrent?.();
      await client.dispatch({ bytes, method: "writeBlob", storageKey });
    },
    async writeBytes(storageKey, bytes, assertCurrent) {
      assertCurrent?.();
      await client.dispatch({ bytes, method: "writeBlob", storageKey });
    },
  };
}

export function createDeviceStorage(
  origin: string,
  label: string,
  createTransport: (upstream: string) => DeviceTransport,
): EngineDeviceStorage {
  return {
    blobKey: crypto.getRandomValues(new Uint8Array(32)),
    blobs: new Map(),
    databaseId: `${label}-${crypto.randomUUID()}`,
    db: new Database(":memory:"),
    errors: [],
    forgery: createForgeryInterceptorState(),
    incidents: [],
    runtimePeerSeed: crypto.randomUUID(),
    transport: createTransport(origin),
  };
}

function createMemoryEngineBlobStore(
  blobs: Map<string, Uint8Array>,
): EngineWasmBlobStore {
  return {
    deleteBlob: (key) => {
      blobs.delete(key);
    },
    readBlob: (key) => blobs.get(key) ?? null,
    writeBlob: (key, bytes) => {
      blobs.set(key, bytes.slice());
    },
  };
}

function rewriteOriginUrl(
  input: string | URL | Request,
  fromOrigin: string,
  toOrigin: string,
): string | URL | Request {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (!rawUrl.startsWith(fromOrigin)) {
    return input;
  }
  const rewritten = `${toOrigin}${rawUrl.slice(fromOrigin.length)}`;
  if (input instanceof Request) {
    return new Request(rewritten, input);
  }
  return rewritten;
}

function hasBearerAuthorization(
  input: string | URL | Request,
  init?: RequestInit,
): boolean {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const auth = headers.get("authorization");
  return typeof auth === "string" && auth.startsWith("Bearer ");
}

function withBearerToken(
  input: string | URL | Request,
  init: RequestInit | undefined,
  token: string,
): { readonly input: string | URL | Request; readonly init: RequestInit } {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("authorization", `Bearer ${token}`);
  return { input, init: { ...init, headers } };
}

function resolveRawUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function readBodyText(
  body: RequestInit["body"] | undefined,
): { readonly isBinary: boolean; readonly text: string } | null {
  if (typeof body === "string") {
    return { isBinary: false, text: body };
  }
  if (body instanceof Uint8Array) {
    return { isBinary: true, text: new TextDecoder().decode(body) };
  }
  if (body instanceof ArrayBuffer) {
    return { isBinary: true, text: new TextDecoder().decode(body) };
  }
  if (ArrayBuffer.isView(body)) {
    return {
      isBinary: true,
      text: new TextDecoder().decode(
        new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      ),
    };
  }
  return null;
}

async function applyForgeryIfConfigured(input: {
  readonly canonicalOrigin: string;
  readonly init: RequestInit | undefined;
  readonly rawUrl: string;
  readonly shell: Tearleads | undefined;
  readonly storage: EngineDeviceStorage;
}): Promise<RequestInit | undefined> {
  const { canonicalOrigin, init, rawUrl, shell, storage } = input;
  if (storage.forgery.forgedByUpdateId.size === 0 || !shell) {
    return init;
  }
  const decoded = readBodyText(init?.body);
  if (!decoded) return init;
  const dbCrypto = readEnrolledDeviceCryptoFromDb(
    storage.db,
    shell.session.userId,
    canonicalOrigin,
  );
  const signingPrivateKey =
    dbCrypto.artifactSigner?.privateKey ??
    shell.identity.signingKeyPair?.signingPrivateKey ??
    null;
  const userSecretKeys = [
    ...dbCrypto.userEncryptionSecretKeys,
    ...(shell.identity.encapsulationKeyPair
      ? [shell.identity.encapsulationKeyPair.secretKey]
      : []),
  ];
  const nextBody = await maybeForgeSyncRequestBody({
    rawBody: decoded.text,
    signingPrivateKey,
    state: storage.forgery,
    url: rawUrl,
    userSecretKeys,
  });
  if (nextBody === decoded.text) return init;
  return {
    ...init,
    body: decoded.isBinary ? new TextEncoder().encode(nextBody) : nextBody,
  };
}

async function recordForgeryResponseIfNeeded(
  storage: EngineDeviceStorage,
  rawUrl: string,
  response: Response,
): Promise<void> {
  if (storage.forgery.forgedByUpdateId.size === 0 || !response.ok) return;
  if (rawUrl.includes("writer-projections/query")) {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    recordProjectionResponseForForgery(storage.forgery, rawUrl, body);
  } else if (/\/principals\/group\/[^/]+\/policy(?:\?|$)/u.test(rawUrl)) {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    recordGroupPolicyResponseForForgery(storage.forgery, body);
  }
}

function createDeviceSyncFetch(
  storage: EngineDeviceStorage,
  canonicalOrigin: string,
  proxyOrigin: string,
  getClient: () => EngineClient,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  let renewalInFlight: Promise<string | null> | null = null;
  const renewToken = (client: EngineClient, shell: Tearleads) => {
    if (!renewalInFlight) {
      renewalInFlight = refreshAuthSessionToken({
        canonicalOrigin,
        client,
        isForegroundLoginActive: () =>
          (foregroundLoginCountByClient.get(client) ?? 0) > 0,
        onSessionTokenUpdated: (nextToken) => {
          const installed = installedSyncStateByClient.get(client);
          if (installed) installed.sessionToken = nextToken;
        },
        proxyOrigin,
        shell,
        storage,
      }).finally(() => {
        renewalInFlight = null;
        renewalPromiseByClient.delete(client);
      });
      renewalPromiseByClient.set(client, renewalInFlight);
    }
    return renewalInFlight;
  };
  return async (input, init) => {
    const client = getClient();
    const shell = renewalShellByClient.get(client);
    const rawUrl = resolveRawUrl(input);
    const target = rewriteOriginUrl(input, canonicalOrigin, proxyOrigin);
    const effectiveInit = await applyForgeryIfConfigured({
      canonicalOrigin,
      init,
      rawUrl,
      shell,
      storage,
    });
    let response = await globalThis.fetch(target, effectiveInit);
    if (
      shell &&
      hasBearerAuthorization(input, effectiveInit) &&
      (await isSessionRefreshRequiredResponse(response))
    ) {
      const nextToken = await renewToken(client, shell);
      if (nextToken) {
        const retried = withBearerToken(target, effectiveInit, nextToken);
        response = await globalThis.fetch(retried.input, retried.init);
      }
    }
    await recordForgeryResponseIfNeeded(storage, rawUrl, response);
    return response;
  };
}

function wireSyncErrorRecording(
  client: EngineClient,
  storage: EngineDeviceStorage,
): void {
  const seenLaneErrors = new Map<string, string>();
  client.onSyncError((message) => {
    storage.errors.push({ cause: message, message });
  });
  client.onSyncStatus((status) => {
    const errs = status.lastLaneErrors;
    if (!errs) return;
    for (const [key, message] of Object.entries(errs)) {
      if (seenLaneErrors.get(key) !== message) {
        seenLaneErrors.set(key, message);
        storage.errors.push({ cause: message, message });
      }
    }
  });
}

export async function openDeviceEngineClient(
  storage: EngineDeviceStorage,
  origin: string,
  online: boolean,
): Promise<EngineClient> {
  const wasmModule = await loadEngineWasmModule();
  const host = createEngineWasmHost({
    blobEncryption: {
      key: storage.blobKey,
      namespace: storage.databaseId,
    },
    blobs: createMemoryEngineBlobStore(storage.blobs),
    database: createBunSqliteAdapter(storage.db),
    runtimePeerSeed: storage.runtimePeerSeed,
    wasmModule,
  });
  const canonicalOrigin = resolveCanonicalApiOrigin(origin) ?? origin;
  const proxyOrigin =
    resolveCanonicalApiOrigin(storage.transport.origin) ??
    storage.transport.origin;
  let clientRef!: EngineClient;
  const transport = createDirectEngineTransport(host, {
    closeHostOnClose: true,
    syncNetwork: {
      createWebSocket: (url) => new globalThis.WebSocket(url),
      fetchImpl: createDeviceSyncFetch(
        storage,
        canonicalOrigin,
        proxyOrigin,
        () => clientRef,
      ),
    },
  });
  const client = createEngineClient(transport);
  clientRef = client;
  wireSyncErrorRecording(client, storage);
  await client.dispatch({ method: "migrateSchema" });
  if (!online) {
    await client
      .dispatch({ method: "syncSetOnline", online: false })
      .catch(() => undefined);
  }
  return client;
}
