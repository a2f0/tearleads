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

/**
 * Best-effort self-revocation of the locally enrolled device during a paired or
 * recovered install's log out, while it still holds its session and device key.
 * Returns `true` when `removeDevice` committed on the API (which also destroys
 * the device's open server sessions), or `false` to fall back to plain remote
 * logout. Rethrows on abort so wall-clock logout timeouts complete immediately.
 */
async function tryRevokeEnrolledDeviceOnLogout(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly signal: AbortSignal;
  readonly tearleads: Tearleads;
  readonly timeoutMs: number;
}): Promise<boolean> {
  const userId = input.tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(input.tearleads.identity);
  const apiOrigin = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  if (!userId || !rootPub || !apiOrigin) {
    return false;
  }
  try {
    const enrolled = await input.client.dispatch({
      identityTrustDomain: apiOrigin,
      method: "getDeviceEnrollment",
      userId,
    });
    if (input.signal.aborted) {
      throw new Error("Logout timed out");
    }
    if (
      enrolled.kind !== "deviceEnrollment" ||
      enrolled.enrollment?.status !== "enrolled" ||
      !enrolled.enrollment.deviceId
    ) {
      return false;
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
    return true;
  } catch (error: unknown) {
    if (input.signal.aborted) {
      throw error;
    }
    input.tearleads.logError("Failed to revoke device on logout", error);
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
    await ensureAuthenticatedEngineSyncSession(
      input.client,
      input.apiBaseUrl,
      input.tearleads,
    );
    if (controller.signal.aborted) {
      throw new Error("Logout timed out");
    }
    const revoked = input.revokeCurrentDevice
      ? await tryRevokeEnrolledDeviceOnLogout({
          apiBaseUrl: input.apiBaseUrl,
          client: input.client,
          signal: controller.signal,
          tearleads: input.tearleads,
          timeoutMs: input.timeoutMs,
        })
      : false;
    if (revoked) {
      // Removing this device already destroyed its server sessions; stop the
      // local sync runtime immediately without a redundant POST /auth/logout.
      await input.client
        .dispatch({ method: "syncLogout", revokeSession: false })
        .catch(() => undefined);
    } else {
      await runEngineRemoteAuthWorkflow(
        input.client,
        { operation: "logout" },
        { signal: controller.signal, timeoutMs: input.timeoutMs },
      );
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(wallClockTimer);
  }
}
