import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createDirectEngineTransport,
  createEngineClient,
  createEngineRuntimeShell,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  listEngineDocumentFinalVoidUpdateIds,
  renewSessionViaEngine,
  resolveCanonicalApiOrigin,
} from "@tearleads/client-sdk/engine-workflows";
import { readEnrolledDeviceCryptoFromDb } from "./engineDeviceDb";
import {
  flushEngineSyncControl,
  setEngineSyncOnline,
  shellByClient,
  syncLiveEngineCredentials,
  waitForDiscoveryQuiet,
  waitForEngineIdle,
} from "./engineDeviceSyncControl";
import type { EngineDeviceStorage } from "./engineDeviceTypes";
import {
  maybeForgeSyncRequestBody,
  recordGroupPolicyResponseForForgery,
  recordProjectionResponseForForgery,
} from "./forgeOutgoingUpdate";

export type { EnrolledDeviceCrypto } from "./engineDeviceDb";
export {
  forgeQueuedUpdateSpansInDb,
  readEnrolledDeviceCryptoFromDb,
  readFailedDocumentLanesFromDb,
  readRetiredGroupGrantsFromDb,
  readSecurityIncidentsFromDb,
  readVoidedUpdateErrorsFromDb,
} from "./engineDeviceDb";
export { createDeviceStorage } from "./engineDeviceStorage";
export type { EngineDeviceStorage } from "./engineDeviceTypes";
export {
  flushEngineSyncControl,
  setEngineSyncOnline,
  shellByClient,
  syncLiveEngineCredentials,
  waitForDiscoveryQuiet,
  waitForEngineIdle,
};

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
) {
  const answer = await engine.dispatch({
    archiveBytes: bytes,
    method: "restoreBackup",
    options: {
      ...(password ? { password } : { allowUnencrypted: true }),
      trustDomain: origin,
    },
  });
  if (answer.kind !== "backupRestored") {
    throw new Error(`Unexpected answer to a restore: ${answer.kind}`);
  }
  return answer.result;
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
    storage.sql,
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
  return async (input, init) => {
    const shell = shellByClient.get(getClient());
    const rawUrl = resolveRawUrl(input);
    const target = rewriteOriginUrl(input, canonicalOrigin, proxyOrigin);
    const effectiveInit = await applyForgeryIfConfigured({
      canonicalOrigin,
      init,
      rawUrl,
      shell,
      storage,
    });
    const response = await globalThis.fetch(target, effectiveInit);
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

export function createDeviceRuntimeShell(input: {
  readonly engine: EngineClient;
  readonly online: boolean;
  readonly origin: string;
  readonly storage: EngineDeviceStorage;
}): Tearleads {
  const { engine, online, origin, storage } = input;
  let shell!: Tearleads;
  shell = createEngineRuntimeShell({
    apiBaseUrl: storage.transport.origin,
    blobStore: createEngineBackedBlobStore(engine),
    identityTrustDomain: origin,
    loadDocumentFinalVoidUpdateIds: (documentId) =>
      listEngineDocumentFinalVoidUpdateIds(engine, documentId),
    logger: {
      log: () => undefined,
      logError: (message, cause) => storage.errors.push({ cause, message }),
    },
    onSecurityIncident: (incident) => {
      storage.incidents.push(incident);
    },
    onSessionExpired: async () => renewSessionViaEngine(engine, shell, origin),
    online,
  });
  return shell;
}

export async function openDeviceEngineClient(
  storage: EngineDeviceStorage,
  origin: string,
  online: boolean,
): Promise<EngineClient> {
  const host = await storage.openEngineHost();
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
  try {
    await client.dispatch({ method: "migrateSchema" });
  } catch (error) {
    // A native host keeps its database file open until it is closed.
    await client.close().catch(() => undefined);
    throw error;
  }
  if (!online) {
    await client
      .dispatch({ method: "syncSetOnline", online: false })
      .catch(() => undefined);
  }
  return client;
}
