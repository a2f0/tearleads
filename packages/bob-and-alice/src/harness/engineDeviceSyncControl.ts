import {
  DOCUMENTS_APP_KIND,
  type EngineClient,
  type EngineWasmSyncStatus,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  buildSyncCredentialsPayload,
  computeCredentialsFingerprint,
  enqueueClientWorkflow,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveLiveSyncSigner,
  resolveSignerDeviceId,
} from "@tearleads/client-sdk/engine-workflows";
import { readEnrolledDeviceCryptoFromDb } from "./engineDeviceDb";
import type { EngineDeviceStorage } from "./engineDeviceTypes";

interface InstalledSyncState {
  credsKey: string;
  sessionToken: string;
  startKey: string;
}

const syncControlQueueByClient = new WeakMap<EngineClient, Promise<void>>();
export const installedSyncStateByClient = new WeakMap<
  EngineClient,
  InstalledSyncState
>();
export const renewalShellByClient = new WeakMap<EngineClient, Tearleads>();
export const renewalPromiseByClient = new WeakMap<
  EngineClient,
  Promise<string | null>
>();
export const foregroundLoginCountByClient = new WeakMap<EngineClient, number>();

export function bindEngineRenewalShell(
  engine: EngineClient,
  shell: Tearleads,
): void {
  renewalShellByClient.set(engine, shell);
}

export async function runWithEngineForegroundLogin<T>(
  engine: EngineClient,
  work: () => Promise<T>,
): Promise<T> {
  const pendingRenewal = renewalPromiseByClient.get(engine);
  if (pendingRenewal) {
    await pendingRenewal.catch(() => null);
  }
  const prev = foregroundLoginCountByClient.get(engine) ?? 0;
  foregroundLoginCountByClient.set(engine, prev + 1);
  try {
    return await work();
  } finally {
    const next = (foregroundLoginCountByClient.get(engine) ?? 1) - 1;
    if (next <= 0) {
      foregroundLoginCountByClient.delete(engine);
    } else {
      foregroundLoginCountByClient.set(engine, next);
    }
  }
}

function enqueueSyncControl(
  engine: EngineClient,
  work: () => Promise<void>,
): Promise<void> {
  const prev = syncControlQueueByClient.get(engine) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  syncControlQueueByClient.set(engine, settled);
  return next;
}

export function flushEngineSyncControl(engine: EngineClient): Promise<void> {
  return syncControlQueueByClient.get(engine) ?? Promise.resolve();
}

export function setEngineSyncOnline(
  engine: EngineClient,
  online: boolean,
): Promise<void> {
  return enqueueSyncControl(engine, async () => {
    await engine
      .dispatch({ method: "syncSetOnline", online })
      .catch(() => undefined);
  });
}

async function resolveEnrichedSyncSigner(
  engine: EngineClient,
  shell: Tearleads,
  origin: string,
  trustDomain: string,
  userId: string,
  storage: EngineDeviceStorage,
) {
  const enrolledRes = await engine
    .dispatch({
      identityTrustDomain: trustDomain,
      method: "getDeviceEnrollment",
      userId,
    })
    .catch(() => null);
  const enrolledDevice =
    enrolledRes?.kind === "deviceEnrollment" &&
    enrolledRes.enrollment?.status === "enrolled"
      ? enrolledRes.enrollment
      : null;
  const dbCrypto = readEnrolledDeviceCryptoFromDb(storage.db, userId, origin);
  const runtimeSnapshot = shell.runtime.input();
  const enrichedCrypto = {
    ...runtimeSnapshot.crypto,
    artifactSigner:
      dbCrypto.artifactSigner ?? runtimeSnapshot.crypto.artifactSigner,
    userEncryptionSecretKeys:
      dbCrypto.userEncryptionSecretKeys.length > 0
        ? dbCrypto.userEncryptionSecretKeys
        : runtimeSnapshot.crypto.userEncryptionSecretKeys,
  };
  const signer = resolveLiveSyncSigner(
    enrolledDevice,
    enrichedCrypto,
    shell.identity.signingFingerprint,
  );
  const deviceId =
    signer?.deviceId ??
    resolveSignerDeviceId(enrichedCrypto, shell.identity.signingFingerprint) ??
    "pre-auth-device";
  return { deviceId, enrichedCrypto, signer };
}

async function ensureSyncStartedOrSessionUpdated(input: {
  readonly authToken: string;
  readonly deviceId: string;
  readonly engine: EngineClient;
  readonly prev: InstalledSyncState | undefined;
  readonly startKey: string;
  readonly trustDomain: string;
  readonly userId: string;
}): Promise<boolean> {
  const { authToken, deviceId, engine, prev, startKey, trustDomain, userId } =
    input;
  const statusRes = await engine
    .dispatch({ method: "syncStatus" })
    .catch(() => null);
  const isActive =
    statusRes?.kind === "syncStatus" &&
    statusRes.status.lifecycle === "active" &&
    statusRes.status.authenticated;
  const needsStart = !isActive || prev?.startKey !== startKey;
  if (needsStart) {
    await enqueueClientWorkflow(engine, async () => {
      await engine.dispatch({
        config: {
          apiOrigin: trustDomain,
          appKind: DOCUMENTS_APP_KIND,
          deviceId,
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session: { issuedAtMs: Date.now(), token: authToken, userId },
      });
    });
  } else if (prev.sessionToken !== authToken) {
    await engine.dispatch({
      method: "syncSetSession",
      session: { issuedAtMs: Date.now(), token: authToken, userId },
    });
  }
  return needsStart;
}

async function applyLiveSyncCredentials(
  engine: EngineClient,
  shell: Tearleads,
  origin: string,
  storage: EngineDeviceStorage,
): Promise<void> {
  const session = shell.session.snapshot;
  const online = shell.network.online && shell.session.syncEnabled;
  if (!session.isAuthenticated || !session.userId || !session.authToken) {
    installedSyncStateByClient.delete(engine);
    await engine
      .dispatch({ method: "syncSetOnline", online })
      .catch(() => undefined);
    return;
  }
  const trustDomain = resolveCanonicalApiOrigin(origin) ?? origin;
  const { authToken, userId } = session;
  const { deviceId, enrichedCrypto, signer } = await resolveEnrichedSyncSigner(
    engine,
    shell,
    origin,
    trustDomain,
    userId,
    storage,
  );
  const startKey = `${trustDomain}|${userId}|${deviceId}`;
  const prev = installedSyncStateByClient.get(engine);
  const needsStart = await ensureSyncStartedOrSessionUpdated({
    authToken,
    deviceId,
    engine,
    prev,
    startKey,
    trustDomain,
    userId,
  });
  const organizationId =
    session.organizationId ?? session.defaultOrganizationId;
  const encryptionKeys = resolveEncryptionSecretKeys(enrichedCrypto);
  const credsKey =
    organizationId && signer
      ? (computeCredentialsFingerprint({
          encryptionKeys,
          organizationId,
          signer,
          userId,
        }) ?? "")
      : "";
  if (organizationId && signer && (needsStart || prev?.credsKey !== credsKey)) {
    const creds = await buildSyncCredentialsPayload({
      encryptionKeys,
      organizationId,
      signer,
      userId,
    });
    await engine.dispatch({
      credentials: creds,
      method: "syncInstallCredentials",
    });
  }
  installedSyncStateByClient.set(engine, {
    credsKey,
    sessionToken: authToken,
    startKey,
  });
  await engine.dispatch({ method: "syncSetOnline", online });
}

export function syncLiveEngineCredentials(
  engine: EngineClient,
  shell: Tearleads,
  origin: string,
  storage: EngineDeviceStorage,
): Promise<void> {
  return enqueueSyncControl(engine, () =>
    applyLiveSyncCredentials(engine, shell, origin, storage),
  );
}

function isSyncStatusQuiet(status: EngineWasmSyncStatus): boolean {
  return (
    status.pendingHttpRequestId === null &&
    status.pendingDocumentSyncs.length === 0 &&
    status.pendingAttachmentSyncs.length === 0 &&
    status.rootRefreshInProgress !== true
  );
}

export async function waitForDiscoveryQuiet(
  engine: EngineClient,
  timeoutMs = 15_000,
): Promise<boolean> {
  await flushEngineSyncControl(engine);
  const deadline = Date.now() + timeoutMs;
  let consecutiveQuiet = 0;
  while (Date.now() < deadline) {
    const res = await engine
      .dispatch({ method: "syncStatus" })
      .catch(() => null);
    if (res?.kind !== "syncStatus") {
      return true;
    }
    const quiet =
      res.status.pendingDocumentSyncs.length === 0 &&
      res.status.discoveryHttpInFlight !== true &&
      res.status.rootRefreshInProgress !== true;
    if (quiet) {
      consecutiveQuiet += 1;
      if (consecutiveQuiet >= 2) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    } else {
      consecutiveQuiet = 0;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return false;
}

export async function waitForEngineIdle(
  engine: EngineClient,
  timeoutMs = 20_000,
): Promise<boolean> {
  await flushEngineSyncControl(engine);
  const deadline = Date.now() + timeoutMs;
  let consecutiveQuiet = 0;
  while (Date.now() < deadline) {
    await flushEngineSyncControl(engine);
    const res = await engine
      .dispatch({ method: "syncStatus" })
      .catch(() => null);
    if (res?.kind !== "syncStatus") {
      return true;
    }
    if (isSyncStatusQuiet(res.status)) {
      consecutiveQuiet += 1;
      if (consecutiveQuiet >= 2) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    } else {
      consecutiveQuiet = 0;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return false;
}
