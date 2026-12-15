import type {
  EngineClient,
  RootPublicIdentity,
  Tearleads,
  UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import type { EngineRemoteDeviceActorInput } from "@tearleads/core/engine-wasm";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { EngineHostSnapshot } from "./EngineProvider";
import {
  buildRootKeysFromIdentity,
  ensureAuthenticatedEngineSyncSession,
  resolveReadyEngineClientForIdentity,
} from "./engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

export function parseEngineDeviceDescriptor(
  value: unknown,
): UserDeviceDescriptor | null {
  if (!isPlainRecord(value)) return null;
  const platform = readRecordField(value, "platform");
  if (
    platform !== "android" &&
    platform !== "cli" &&
    platform !== "desktop" &&
    platform !== "ios" &&
    platform !== "web"
  ) {
    return null;
  }
  return { os: readNonEmptyString(readRecordField(value, "os")), platform };
}

export function resolveRootPublicKeys(identity: Tearleads["identity"]): {
  readonly rootRecoveryPublicKeyBase64: string;
  readonly rootSigningPublicKeyBase64: string;
} | null {
  const { encapsulationKeyPair, rootIdentity, signingKeyPair } = identity;
  if (signingKeyPair && encapsulationKeyPair) {
    return {
      rootRecoveryPublicKeyBase64: bytesToBase64(
        encapsulationKeyPair.publicKey,
      ),
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
    };
  }
  if (rootIdentity) {
    return {
      rootRecoveryPublicKeyBase64: bytesToBase64(
        rootIdentity.encapsulationPublicKey,
      ),
      rootSigningPublicKeyBase64: bytesToBase64(rootIdentity.signingPublicKey),
    };
  }
  return null;
}

export function resolveMutationActor(
  identity: Tearleads["identity"],
): EngineRemoteDeviceActorInput | null {
  const rootKeys = buildRootKeysFromIdentity(identity);
  return rootKeys ? { kind: "root", ...rootKeys } : null;
}

export function extractApprovedRootIdentity(
  data: Readonly<Record<string, unknown>>,
  signingFingerprint: string,
): RootPublicIdentity | null {
  const signingPublicKeyBase64 = readNonEmptyString(
    readRecordField(data, "rootSigningPublicKeyBase64"),
  );
  const encapsulationPublicKeyBase64 = readNonEmptyString(
    readRecordField(data, "rootEncapsulationPublicKeyBase64"),
  );
  if (!signingPublicKeyBase64 || !encapsulationPublicKeyBase64) {
    return null;
  }
  return {
    encapsulationPublicKey: base64ToBytes(encapsulationPublicKeyBase64),
    signingFingerprint,
    signingPublicKey: base64ToBytes(signingPublicKeyBase64),
  };
}

type RevokeOnLogoutOutcome = "revoked" | "failed" | "timed_out" | "skipped";

const REVOKE_SUB_BUDGET_MS = 5_000;

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("Logout timed out"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Logout timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Best-effort self-revocation of the locally enrolled device during a paired or
 * recovered install's log out, while it still holds its session and device key.
 * Runs under its own shorter sub-budget so a slow revocation still leaves time
 * to cancel the in-flight request and fall back to a plain session logout.
 */
async function tryRevokeEnrolledDeviceOnLogout(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly signal: AbortSignal;
  readonly tearleads: Tearleads;
  readonly timeoutMs: number;
}): Promise<RevokeOnLogoutOutcome> {
  const userId = input.tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(input.tearleads.identity);
  const apiOrigin = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  if (!userId || !rootPub || !apiOrigin) {
    return "skipped";
  }
  try {
    const enrolled = await raceWithAbort(
      input.client.dispatch({
        identityTrustDomain: apiOrigin,
        method: "getDeviceEnrollment",
        userId,
      }),
      input.signal,
    );
    if (
      enrolled.kind !== "deviceEnrollment" ||
      enrolled.enrollment?.status !== "enrolled" ||
      !enrolled.enrollment.deviceId
    ) {
      return "skipped";
    }
    await runEngineRemoteAuthWorkflow(
      input.client,
      {
        actor: { kind: "enrolledDevice" },
        operation: "removeDevice",
        rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
        rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
        targetDeviceId: enrolled.enrollment.deviceId,
        userId,
      },
      { signal: input.signal, timeoutMs: input.timeoutMs },
    );
    return "revoked";
  } catch (error: unknown) {
    if (input.signal.aborted) {
      return "timed_out";
    }
    input.tearleads.logError("Failed to revoke device on logout", error);
    return "failed";
  }
}

async function cancelRevokeAndSendSyncLogout(
  client: EngineClient,
  signal: AbortSignal,
): Promise<void> {
  let settled = false;
  let onSettled: (() => void) | null = null;
  const unsubscribe = client.onSyncStatus((status) => {
    if (
      status.lifecycle === "logged_out" &&
      status.pendingHttpRequestId === null
    ) {
      settled = true;
      onSettled?.();
    }
  });
  try {
    const result = await raceWithAbort(
      client.dispatch({ method: "syncLogout", revokeSession: true }),
      signal,
    );
    if (
      result.kind !== "syncStatus" ||
      result.status.pendingHttpRequestId === null ||
      settled
    ) {
      return;
    }
    await raceWithAbort(
      new Promise<void>((resolve) => {
        onSettled = resolve;
      }),
      signal,
    );
  } finally {
    unsubscribe();
  }
}

async function runRevokeWithSubBudget(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly outerSignal: AbortSignal;
  readonly tearleads: Tearleads;
  readonly totalTimeoutMs: number;
}): Promise<RevokeOnLogoutOutcome> {
  const revokeTimeoutMs = Math.max(
    1,
    Math.min(REVOKE_SUB_BUDGET_MS, Math.floor(input.totalTimeoutMs / 2)),
  );
  const revokeController = new AbortController();
  const onOuterAbort = () => revokeController.abort();
  input.outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  const revokeTimer = setTimeout(
    () => revokeController.abort(),
    revokeTimeoutMs,
  );
  try {
    return await tryRevokeEnrolledDeviceOnLogout({
      apiBaseUrl: input.apiBaseUrl,
      client: input.client,
      signal: revokeController.signal,
      tearleads: input.tearleads,
      timeoutMs: revokeTimeoutMs,
    });
  } finally {
    clearTimeout(revokeTimer);
    input.outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

async function runFallbackSessionLogout(input: {
  readonly client: EngineClient;
  readonly revokeAttempted: boolean;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}): Promise<boolean> {
  try {
    await runEngineRemoteAuthWorkflow(
      input.client,
      { operation: "logout" },
      { signal: input.signal, timeoutMs: input.timeoutMs },
    );
    return true;
  } catch (error: unknown) {
    // If removeDevice committed on the API before its response was lost, the
    // server already destroyed this device's sessions and replies 401 here.
    if (
      input.revokeAttempted &&
      error instanceof EngineRemoteWorkflowError &&
      error.status === 401
    ) {
      return true;
    }
    return false;
  }
}

const LOGOUT_ENGINE_READY_WAIT_MS = 5_000;

/**
 * Resolves the ready `EngineClient` for logout, waiting briefly if the local
 * Rust engine database is still opening after a fresh page load so paired-device
 * self-revocation does not fall back prematurely to plain `POST /auth/logout`.
 */
export async function waitForEngineClientForLogout(input: {
  readonly engineClient: EngineClient | null;
  readonly engineHost: {
    readonly getHostSnapshot: () => EngineHostSnapshot;
  } | null;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly tearleads: Tearleads;
  readonly waitMs?: number | undefined;
}): Promise<EngineClient | null> {
  if (input.engineClient) return input.engineClient;
  const { engineHost, tearleads } = input;
  const fingerprint = tearleads.identity.signingFingerprint;
  if (!engineHost || !fingerprint) return null;
  const alreadyReady = resolveReadyEngineClientForIdentity(
    engineHost.getHostSnapshot(),
    fingerprint,
  );
  if (alreadyReady) return alreadyReady;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      input.ensureIdentityReady(fingerprint),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          resolve,
          input.waitMs ?? LOGOUT_ENGINE_READY_WAIT_MS,
        );
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  return resolveReadyEngineClientForIdentity(
    engineHost.getHostSnapshot(),
    tearleads.identity.signingFingerprint,
  );
}

export async function performRemoteEngineLogout(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly revokeCurrentDevice: boolean;
  readonly tearleads: Tearleads;
  readonly timeoutMs: number;
}): Promise<boolean> {
  // Bound wall-clock logout wait *before* entering the per-client workflow
  // queue so a slow or hung head-of-line request (30s default timeout) never
  // traps the user signed in locally.
  const controller = new AbortController();
  const wallClockTimer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    await raceWithAbort(
      ensureAuthenticatedEngineSyncSession(
        input.client,
        input.apiBaseUrl,
        input.tearleads,
      ),
      controller.signal,
    );
    const outcome: RevokeOnLogoutOutcome = input.revokeCurrentDevice
      ? await runRevokeWithSubBudget({
          apiBaseUrl: input.apiBaseUrl,
          client: input.client,
          outerSignal: controller.signal,
          tearleads: input.tearleads,
          totalTimeoutMs: input.timeoutMs,
        })
      : "skipped";
    if (outcome === "revoked") {
      // Removing this device already destroyed its server sessions; stop the
      // local sync runtime immediately without a redundant POST /auth/logout.
      await input.client
        .dispatch({ method: "syncLogout", revokeSession: false })
        .catch(() => undefined);
      return true;
    }
    if (outcome === "timed_out") {
      await cancelRevokeAndSendSyncLogout(input.client, controller.signal);
      return false;
    }
    return await runFallbackSessionLogout({
      client: input.client,
      revokeAttempted: outcome === "failed",
      signal: controller.signal,
      timeoutMs: input.timeoutMs,
    });
  } catch {
    return false;
  } finally {
    clearTimeout(wallClockTimer);
  }
}
