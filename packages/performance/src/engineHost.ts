import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createDirectEngineTransport,
  createEngineClient,
  DOCUMENTS_APP_KIND,
  type EngineClient,
  type EngineWasmSyncStatus,
  LEGAL_TERMS_VERSION,
} from "@tearleads/client-sdk";
import {
  createEngineWasmHost,
  type EngineOpenIdentityKeyPairsInput,
  type EngineRemoteAuthWorkflowInput,
  type EngineWasmBlobStore,
  type EngineWasmRemoteWorkflowKind,
  type EngineWasmSqliteDatabase,
  type EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";

const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

const TRASH_SYSTEM_CONTAINER = {
  icon: "theme:trash",
  name: "Trash",
  slotNamespace: "tearleads.organization-trash",
} as const;

let cachedWasmModule: WebAssembly.Module | null = null;

async function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    cachedWasmModule = new WebAssembly.Module(
      new Uint8Array(await readFile(ENGINE_WASM_PATH)),
    );
  }
  return cachedWasmModule;
}

type SqliteBinding = string | number | bigint | Uint8Array | null;

function toSqliteBinding(value: unknown): SqliteBinding {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return null;
}

function createMeasuredBunSqliteAdapter(
  db: Database,
  measurements: { calls: number; durationMs: number },
): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const startedAt = performance.now();
      try {
        const statement = db.query(sql);
        const bindings = (options?.bind ?? []).map(toSqliteBinding);
        if (statement.columnNames.length === 0) {
          counts.last = Number(statement.run(...bindings).changes);
          counts.total += counts.last;
          return;
        }
        counts.last = 0;
        options?.columnNames?.push(...statement.columnNames);
        const outputRows = options?.resultRows;
        if (!outputRows) return;
        for (const tuple of statement.values(...bindings)) {
          outputRows.push(Array.isArray(tuple) ? [...tuple] : [tuple]);
        }
      } finally {
        measurements.calls += 1;
        measurements.durationMs += performance.now() - startedAt;
      }
    },
  };
}

function createMemoryBlobStore(): EngineWasmBlobStore {
  const blobs = new Map<string, Uint8Array>();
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

function readStringField(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = Reflect.get(record, key);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function createRandomHex(byteLength: number): string {
  return Buffer.from(
    crypto.getRandomValues(new Uint8Array(byteLength)),
  ).toString("hex");
}

interface PerfSyncRootKeys {
  readonly recoveryPublicKeyBase64: string;
  readonly recoverySecretKeyBase64: string;
  readonly signingPublicKeyBase64: string;
  readonly signingSecretKeyBase64: string;
}

export interface GeneratedPerfIdentity {
  readonly encryptionFingerprint: string;
  readonly keyPairs: EngineOpenIdentityKeyPairsInput;
  readonly rootKeys: PerfSyncRootKeys;
  readonly seedPhrase: string;
  readonly signingFingerprint: string;
}

export async function generatePerfIdentity(
  existingSeedPhrase?: string,
): Promise<GeneratedPerfIdentity> {
  const seedPhrase = existingSeedPhrase ?? createIdentitySeedPhrase();
  const pairs = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const [encryptionFingerprint, signingFingerprint] = await Promise.all([
    toFingerprint(pairs.encapsulationKeyPair.publicKey),
    toFingerprint(pairs.signingKeyPair.signingPublicKey),
  ]);
  return {
    encryptionFingerprint,
    keyPairs: {
      encapsulationPublicKey: pairs.encapsulationKeyPair.publicKey,
      encapsulationSecretKey: pairs.encapsulationKeyPair.secretKey,
      signingPublicKey: pairs.signingKeyPair.signingPublicKey,
      signingSecretKey: pairs.signingKeyPair.signingPrivateKey,
    },
    rootKeys: {
      recoveryPublicKeyBase64: toBase64(pairs.encapsulationKeyPair.publicKey),
      recoverySecretKeyBase64: toBase64(pairs.encapsulationKeyPair.secretKey),
      signingPublicKeyBase64: toBase64(pairs.signingKeyPair.signingPublicKey),
      signingSecretKeyBase64: toBase64(pairs.signingKeyPair.signingPrivateKey),
    },
    seedPhrase,
    signingFingerprint,
  };
}

type RemoteAuthWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

function isMatchingAuthResult(
  result: EngineWasmSyncWorkflowResult | null,
  operation: EngineRemoteAuthWorkflowInput["operation"],
  previousRequestId: number | null,
): result is RemoteAuthWorkflowResult {
  return (
    result !== null &&
    result.kind === "remoteAuthWorkflow" &&
    result.operation === operation &&
    result.requestId !== previousRequestId
  );
}

async function runRemoteAuth(
  client: EngineClient,
  input: EngineRemoteAuthWorkflowInput,
  timeoutMs = 60_000,
): Promise<Readonly<Record<string, unknown>>> {
  const before = await client.dispatch({ method: "syncStatus" });
  const prevId =
    before.kind === "syncStatus"
      ? (before.status.lastWorkflowResult?.requestId ?? null)
      : null;

  const settled = Promise.withResolvers<RemoteAuthWorkflowResult>();
  const timer = setTimeout(
    () =>
      settled.reject(new Error(`Remote auth '${input.operation}' timed out.`)),
    timeoutMs,
  );
  const unsubscribe = client.onSyncStatus((status: EngineWasmSyncStatus) => {
    if (
      isMatchingAuthResult(status.lastWorkflowResult, input.operation, prevId)
    ) {
      settled.resolve(status.lastWorkflowResult);
    }
  });
  try {
    const dispatched = await client.dispatch({
      input,
      method: "remoteAuthWorkflow",
    });
    if (
      dispatched.kind === "syncStatus" &&
      isMatchingAuthResult(
        dispatched.status.lastWorkflowResult,
        input.operation,
        prevId,
      )
    ) {
      settled.resolve(dispatched.status.lastWorkflowResult);
    }
    const result = await settled.promise;
    if (!result.ok) {
      throw new Error(
        result.error ||
          `Remote auth '${input.operation}' failed (${result.status ?? "error"}).`,
      );
    }
    if (
      result.sensitiveResultAvailable &&
      result.requestId !== null &&
      input.claimToken
    ) {
      const claimed = await client.dispatch({
        claimToken: input.claimToken,
        method: "takeRemoteWorkflowResult",
        workflowId: result.requestId,
      });
      if (claimed.kind === "remoteWorkflowResult" && claimed.result.found) {
        return { ...result.data, ...claimed.result.data };
      }
    }
    return isPlainRecord(result.data) ? result.data : {};
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

export interface PerfEngineHost {
  readonly client: EngineClient;
  readonly measurements: { calls: number; durationMs: number };
  close(): Promise<void>;
  login(input: {
    readonly challengeHex?: string;
    readonly identity: GeneratedPerfIdentity;
    readonly userId: string;
  }): Promise<{
    readonly organizationId: string | null;
    readonly rootContainerId: string | null;
    readonly token: string;
    readonly userId: string;
  }>;
  logout(): Promise<boolean>;
  register(identity: GeneratedPerfIdentity): Promise<{
    readonly challenge: string;
    readonly organizationId: string | null;
    readonly rootContainerId: string | null;
    readonly userId: string;
  }>;
  startLiveSync(input: {
    readonly identity: GeneratedPerfIdentity;
    readonly organizationId: string;
    readonly token: string;
    readonly userId: string;
  }): Promise<void>;
  waitForSyncIdle(timeoutMs?: number): Promise<void>;
}

function isSyncSettled(status: EngineWasmSyncStatus): boolean {
  return (
    status.lifecycle === "active" &&
    status.authenticated &&
    status.credentialsInstalled &&
    status.treeReady &&
    status.rootRefreshInProgress !== true &&
    status.pendingHttpRequestId === null &&
    status.pendingDocumentSyncs.length === 0 &&
    status.pendingAttachmentSyncs.length === 0
  );
}

async function registerPerfAccount(
  client: EngineClient,
  identity: GeneratedPerfIdentity,
) {
  await client.dispatch({
    keyPairs: identity.keyPairs,
    method: "openIdentity",
  });
  const data = await runRemoteAuth(client, {
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    claimToken: createRandomHex(16),
    operation: "register",
    rootSigningKeyFingerprint: identity.signingFingerprint,
    systemContainers: [TRASH_SYSTEM_CONTAINER],
  });
  const outcome = readStringField(data, "outcome");
  const userId = readStringField(data, "userId");
  const challenge = readStringField(data, "loginChallenge");
  if (outcome !== "registered" || !userId || !challenge) {
    throw new Error(`Registration refused (${outcome ?? "unknown"}).`);
  }
  return {
    challenge,
    organizationId: readStringField(data, "organizationId"),
    rootContainerId: readStringField(data, "rootContainerId"),
    userId,
  };
}

async function loginPerfAccount(
  client: EngineClient,
  loginInput: Parameters<PerfEngineHost["login"]>[0],
) {
  await client.dispatch({
    keyPairs: loginInput.identity.keyPairs,
    method: "openIdentity",
  });
  const data = await runRemoteAuth(client, {
    addDevice: true,
    ...(loginInput.challengeHex
      ? { challengeHex: loginInput.challengeHex }
      : {}),
    claimToken: createRandomHex(16),
    installSession: true,
    operation: "login",
    rootSigningKeyFingerprint: loginInput.identity.signingFingerprint,
    useOpenRootIdentity: true,
    userId: loginInput.userId,
  });
  const token = readStringField(data, "token");
  const userId = readStringField(data, "userId");
  if (!token || !userId) throw new Error("Login failed.");
  return {
    organizationId: readStringField(data, "organizationId"),
    rootContainerId: readStringField(data, "rootContainerId"),
    token,
    userId,
  };
}

async function startPerfLiveSync(
  client: EngineClient,
  origin: string,
  syncInput: Parameters<PerfEngineHost["startLiveSync"]>[0],
): Promise<void> {
  const deviceId = `perf-${syncInput.identity.signingFingerprint.slice(0, 12)}`;
  await client.dispatch({
    config: {
      apiOrigin: origin,
      appKind: DOCUMENTS_APP_KIND,
      deviceId,
      userId: syncInput.userId,
    },
    initialCrawl: true,
    method: "syncStart",
    session: {
      issuedAtMs: Date.now(),
      token: syncInput.token,
      userId: syncInput.userId,
    },
  });
  await client.dispatch({
    credentials: {
      author: {
        organizationId: syncInput.organizationId,
        signerDeviceId: deviceId,
        signerPublicKeyBase64:
          syncInput.identity.rootKeys.signingPublicKeyBase64,
        signerSecretKeyBase64:
          syncInput.identity.rootKeys.signingSecretKeyBase64,
        signerUserId: syncInput.userId,
      },
      callerKeys: {
        userSecretKeysByFingerprint: {
          [syncInput.identity.encryptionFingerprint]:
            syncInput.identity.rootKeys.recoverySecretKeyBase64,
        },
      },
    },
    method: "syncInstallCredentials",
  });
}

async function waitForPerfSyncIdle(
  client: EngineClient,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.dispatch({ method: "syncStatus" });
    if (res.kind === "syncStatus" && isSyncSettled(res.status)) {
      const pending = await client.dispatch({ method: "listPendingWrites" });
      if (pending.kind === "pendingWrites" && pending.result.totalCount === 0) {
        return;
      }
    }
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for Rust engine sync to settle.");
}

/**
 * Opens an in-memory Rust WASM `EngineClient` over `bun:sqlite` with SQL call
 * attribution for performance probes (`perf:provision`, `perf:seed`,
 * `perf:realtime`).
 */
export async function openPerfEngineHost(input: {
  readonly fetchImpl?: typeof fetch;
  readonly origin: string;
}): Promise<PerfEngineHost> {
  const db = new Database(":memory:", { safeIntegers: true });
  const measurements = { calls: 0, durationMs: 0 };
  const wasmModule = await loadEngineWasmModule();
  const host = createEngineWasmHost({
    blobs: createMemoryBlobStore(),
    database: createMeasuredBunSqliteAdapter(db, measurements),
    wasmModule,
  });
  const customFetch = input.fetchImpl;
  const transport = createDirectEngineTransport(host, {
    closeHostOnClose: true,
    syncNetwork: customFetch
      ? { fetchImpl: (url, init) => customFetch(url, init) }
      : {},
  });
  const client = createEngineClient(transport);
  await client.dispatch({ method: "migrateSchema" });

  let preAuthStarted = false;
  async function ensurePreAuthSync(signingFingerprint: string): Promise<void> {
    if (preAuthStarted) return;
    await client.dispatch({
      config: {
        apiOrigin: input.origin,
        appKind: DOCUMENTS_APP_KIND,
        deviceId: `perf-${signingFingerprint.slice(0, 12)}`,
        userId: `pre-auth-${signingFingerprint.slice(0, 12)}`,
      },
      initialCrawl: false,
      method: "syncStart",
    });
    preAuthStarted = true;
  }

  return {
    client,
    measurements,
    async close() {
      await client.close().catch(() => undefined);
      try {
        db.close();
      } catch {
        // Already closed.
      }
    },
    async register(identity) {
      await ensurePreAuthSync(identity.signingFingerprint);
      return registerPerfAccount(client, identity);
    },
    async login(loginInput) {
      await ensurePreAuthSync(loginInput.identity.signingFingerprint);
      return loginPerfAccount(client, loginInput);
    },
    async logout() {
      try {
        await runRemoteAuth(client, { operation: "logout" });
        return true;
      } catch {
        return false;
      }
    },
    startLiveSync: (syncInput) =>
      startPerfLiveSync(client, input.origin, syncInput),
    waitForSyncIdle: (timeoutMs) => waitForPerfSyncIdle(client, timeoutMs),
  };
}
