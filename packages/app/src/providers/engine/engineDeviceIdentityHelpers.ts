import type {
  EngineClient,
  RootPublicIdentity,
  Tearleads,
  UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import type { EngineRemoteDeviceActorInput } from "@tearleads/core/engine-wasm";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { EngineHostContextValue } from "./EngineProvider";
import {
  buildRootKeysFromIdentity,
  ensureAuthenticatedEngineSyncSession,
  resolveReadyEngineClientForIdentity,
} from "./engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  raceWithAbort,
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

type RevokeAttemptResult =
  | { readonly status: "revoked" }
  | { readonly serverMayHaveCommitted: boolean; readonly status: "failed" }
  | { readonly status: "timed_out" }
  | { readonly status: "skipped" };

export interface RemoteEngineLogoutOutcome {
  readonly revoke: "not_requested" | "confirmed" | "unconfirmed";
  readonly session: "ended" | "unconfirmed";
}

const REVOKE_SUB_BUDGET_MS = 5_000;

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
}): Promise<RevokeAttemptResult> {
  const userId = input.tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(input.tearleads.identity);
  const apiOrigin = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  if (!userId || !rootPub || !apiOrigin) {
    return { status: "skipped" };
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
      return { status: "skipped" };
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
    return { status: "revoked" };
  } catch (error: unknown) {
    if (input.signal.aborted) {
      return { status: "timed_out" };
    }
    input.tearleads.logError("Failed to revoke device on logout", error);
    return {
      serverMayHaveCommitted:
        error instanceof EngineRemoteWorkflowError &&
        error.serverMayHaveCommitted === true,
      status: "failed",
    };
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
  } catch {
    // Best-effort cancellation and logout; local logout still proceeds.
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
}): Promise<RevokeAttemptResult> {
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
  readonly revokeRequested: boolean;
  readonly revokeServerMayHaveCommitted: boolean;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}): Promise<RemoteEngineLogoutOutcome> {
  const unconfirmedRevoke = input.revokeRequested
    ? "unconfirmed"
    : "not_requested";
  try {
    await runEngineRemoteAuthWorkflow(
      input.client,
      { operation: "logout" },
      { signal: input.signal, timeoutMs: input.timeoutMs },
    );
    return { revoke: unconfirmedRevoke, session: "ended" };
  } catch (error: unknown) {
    // Only infer that removeDevice committed when its failure explicitly
    // reported `serverMayHaveCommitted` (e.g. lost HTTP response) and the
    // follow-up session logout now sees 401 on the destroyed session.
    if (
      input.revokeServerMayHaveCommitted &&
      error instanceof EngineRemoteWorkflowError &&
      error.status === 401
    ) {
      return { revoke: "confirmed", session: "ended" };
    }
    return { revoke: unconfirmedRevoke, session: "unconfirmed" };
  }
}

const LOGOUT_ENGINE_READY_WAIT_MS = 5_000;

/**
 * Tracks whether a newer authenticated sign-in superseded `sameSignIn` while a
 * logout step was awaiting async work (as distinct from a concurrent renewal
 * refusal, which clears `isAuthenticated` to `false`).
 */
export function trackSubsequentAuthenticatedSignIn(
  tearleads: Tearleads,
  sameSignIn: () => boolean,
): {
  readonly occurred: () => boolean;
  readonly stop: () => void;
} {
  let seen = false;
  const unsubscribe = tearleads.session.subscribe(() => {
    if (!sameSignIn() && tearleads.session.isAuthenticated) {
      seen = true;
    }
  });
  return {
    occurred: () => seen,
    stop: unsubscribe,
  };
}

/**
 * Resolves the ready `EngineClient` for logout, waiting briefly if the local
 * Rust engine database is still opening after a fresh page load so paired-device
 * self-revocation does not fall back prematurely to plain `POST /auth/logout`.
 */
export async function waitForEngineClientForLogout(input: {
  readonly engineClient: EngineClient | null;
  readonly engineHost: Pick<EngineHostContextValue, "getHostSnapshot"> | null;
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

export async function finalizeLocalEngineLogout(input: {
  readonly identitySnapshot: Tearleads["identity"]["snapshot"];
  readonly notifyDeviceRevokeNotConfirmed: boolean;
  readonly onAfterLocalLogout:
    | ((current: () => boolean) => Promise<void>)
    | undefined;
  readonly onDeviceRevokeNotConfirmed: (() => void) | undefined;
  readonly sameSignIn: () => boolean;
  readonly subsequentSignInOccurred: boolean;
  readonly tearleads: Tearleads;
}): Promise<void> {
  const { identitySnapshot, tearleads } = input;
  const sameIdentity = () => tearleads.identity.snapshot === identitySnapshot;
  const sameSignInStill = input.sameSignIn();
  // Preserve confirmed local cleanup when a concurrent session renewal
  // refusal (reason `device_removed` or `null`) signed out this same
  // identity while logout was in flight, matching `Session.logoutRemote`.
  const signedOutByConcurrentRefusal =
    sameIdentity() &&
    !sameSignInStill &&
    !input.subsequentSignInOccurred &&
    !tearleads.session.isAuthenticated;
  if (sameIdentity() && sameSignInStill) {
    tearleads.session.logout();
  }
  const shouldRunCleanup =
    (sameIdentity() && sameSignInStill) || signedOutByConcurrentRefusal;
  // Capture post-logout sign-in generation so a later sign-in or logout
  // supersedes this cleanup, while staying true after return for
  // `runConfirmedLogout`'s post-logout status reporting.
  const samePostLogout = tearleads.session.captureSignIn();
  const current = () =>
    sameIdentity() && !tearleads.session.isAuthenticated && samePostLogout();
  if (!shouldRunCleanup || !current()) {
    return;
  }
  if (input.onAfterLocalLogout) {
    await input.onAfterLocalLogout(current);
  }
  if (current() && input.notifyDeviceRevokeNotConfirmed) {
    input.onDeviceRevokeNotConfirmed?.();
  }
}

export async function performRemoteEngineLogout(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly revokeCurrentDevice: boolean;
  readonly tearleads: Tearleads;
  readonly timeoutMs: number;
}): Promise<RemoteEngineLogoutOutcome> {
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
    const attempt: RevokeAttemptResult = input.revokeCurrentDevice
      ? await runRevokeWithSubBudget({
          apiBaseUrl: input.apiBaseUrl,
          client: input.client,
          outerSignal: controller.signal,
          tearleads: input.tearleads,
          totalTimeoutMs: input.timeoutMs,
        })
      : { status: "skipped" };
    if (attempt.status === "revoked") {
      // Removing this device already destroyed its server sessions; stop the
      // local sync runtime immediately without a redundant POST /auth/logout.
      await raceWithAbort(
        input.client.dispatch({ method: "syncLogout", revokeSession: false }),
        controller.signal,
      ).catch(() => undefined);
      return { revoke: "confirmed", session: "ended" };
    }
    if (attempt.status === "timed_out") {
      // Cancel the pending removeDevice HTTP op and send POST /auth/logout via
      // syncLogout. Because the engine discards the HTTP status of fire-and-
      // forget syncLogout, both revoke and session remain unconfirmed.
      await cancelRevokeAndSendSyncLogout(input.client, controller.signal);
      return { revoke: "unconfirmed", session: "unconfirmed" };
    }
    return await runFallbackSessionLogout({
      client: input.client,
      revokeRequested: input.revokeCurrentDevice,
      revokeServerMayHaveCommitted:
        attempt.status === "failed" && attempt.serverMayHaveCommitted,
      signal: controller.signal,
      timeoutMs: input.timeoutMs,
    });
  } catch {
    return {
      revoke: input.revokeCurrentDevice ? "unconfirmed" : "not_requested",
      session: "unconfirmed",
    };
  } finally {
    clearTimeout(wallClockTimer);
  }
}
