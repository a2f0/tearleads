import type {
  EngineClient,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  RootPublicIdentity,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  ensureUnauthenticatedEngineSyncActive,
  finishEngineDevicePairing,
  generateEngineClaimToken,
  isPlainRecord,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "@tearleads/client-sdk/engine-workflows";
import type { AppHostConfig } from "../../host/AppHostConfig";

const EPHEMERAL_PAIRING_KEY = "0".repeat(64);

export interface RustPairingHandoffProvider {
  readonly rootIdentity: RootPublicIdentity;
  readonly takeHandoff: () => Promise<Readonly<Record<string, unknown>> | null>;
}

/**
 * Opens a short-lived in-memory Rust {@link EngineClient} for unauthenticated
 * device-pairing initiation on fresh (keyless) installs so `startDevicePairing`
 * and `pollDevicePairingStatus` execute in Rust before any per-identity
 * persistent database exists.
 */
export async function openEphemeralPairingEngineClient(
  hostConfig: AppHostConfig,
): Promise<EngineClient | null> {
  if (!hostConfig.createEngineClient) {
    return null;
  }
  const nonce = generateEngineClaimToken().slice(0, 12);
  const client = await hostConfig.createEngineClient({
    dbName: `device-pairing-${nonce}`,
    key: EPHEMERAL_PAIRING_KEY,
    persistence: "memory",
    scopeKey: `device-pairing-${nonce}`,
    transparencyTrustManifestJson: hostConfig.transparencyTrustManifestJson,
  });
  try {
    await client.dispatch({ method: "migrateSchema" });
    await ensureUnauthenticatedEngineSyncActive(
      client,
      hostConfig.apiBaseUrl,
      null,
      hostConfig.transparencyTrustManifestJson,
    );
    return client;
  } catch (error: unknown) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Exports an approved initiator pairing session from `sourceClient` under a
 * one-shot `claimToken` so it can be imported into the target account's
 * persistent `EngineClient` during `finishDevicePairing`.
 */
export async function exportEnginePairingSessionHandoff(
  sourceClient: EngineClient,
  pairingId: string,
): Promise<Readonly<Record<string, unknown>> | null> {
  const data = await runEngineRemoteAuthWorkflow(sourceClient, {
    claimToken: generateEngineClaimToken(),
    operation: "exportPairingSession",
    pairingId,
  });
  const handoff = readRecordField(data, "pairingSessionHandoff");
  return isPlainRecord(handoff) ? handoff : null;
}

/**
 * Completes device pairing against the target account's persistent Rust engine,
 * installing `rootIdentity` on fresh/switched installs so the lifecycle opens
 * `tearleads-<signingFingerprint>`, waiting for database readiness, and rolling
 * back fresh-install identity state on any error or refusal.
 */
export async function completeRustEngineDevicePairing(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly clearDatabase?: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly finishOptions?: FinishDevicePairingOptions | undefined;
  readonly getEngineClient?:
    | ((expectedSigningFingerprint?: string) => EngineClient | null)
    | undefined;
  readonly handoffPayload: Readonly<Record<string, unknown>> | null;
  readonly hadPreviousIdentity: boolean;
  readonly pairingId: string;
  readonly rootIdentity?: RootPublicIdentity | undefined;
  readonly signingFingerprint: string;
  readonly tearleads: Tearleads;
}): Promise<FinishDevicePairingOutcome> {
  const {
    apiBaseUrl,
    clearDatabase,
    ensureIdentityDatabaseReady,
    finishOptions,
    getEngineClient,
    handoffPayload,
    hadPreviousIdentity,
    pairingId,
    rootIdentity,
    signingFingerprint,
    tearleads,
  } = input;
  let installedFreshIdentity = false;
  const rollbackFreshIdentity = () => {
    if (installedFreshIdentity && !hadPreviousIdentity) {
      tearleads.identity.destroy();
      clearDatabase?.();
    }
  };
  try {
    if (
      rootIdentity &&
      tearleads.identity.signingFingerprint !== signingFingerprint
    ) {
      await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
      installedFreshIdentity = !hadPreviousIdentity;
    }
    await ensureIdentityDatabaseReady(signingFingerprint);
    const activeEngineClient = getEngineClient?.(signingFingerprint) ?? null;
    if (!activeEngineClient) {
      rollbackFreshIdentity();
      return {
        reason:
          "Engine device pairing completion requires an open database for the paired identity.",
        status: "unavailable",
      };
    }
    const outcome = await finishEngineDevicePairing(
      activeEngineClient,
      tearleads,
      pairingId,
      signingFingerprint,
      finishOptions,
      handoffPayload,
      apiBaseUrl,
    );
    if (outcome.status !== "paired") {
      rollbackFreshIdentity();
    }
    return outcome;
  } catch (error: unknown) {
    rollbackFreshIdentity();
    throw error;
  }
}
