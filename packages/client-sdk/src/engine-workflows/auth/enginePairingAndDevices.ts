import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type {
  ApproveDevicePairingOptions,
  ApproveDevicePairingOutcome,
  DevicePairingCandidate,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  InspectDevicePairingOutcome,
  PollDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RootPublicIdentity,
  StartDevicePairingOutcome,
} from "../../client";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import {
  applyAuthenticatedEngineSession,
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
  mapSessionTwoFactorInput,
  translateEngineAuthError,
} from "./engineAuthSessionHelpers";
import {
  extractApprovedRootIdentity,
  parseEngineDeviceDescriptor,
  resolveMutationActor,
  resolveRootPublicKeys,
} from "./engineDevicesAndTwoFactor";

interface EngineInspectedCandidateBinding {
  readonly client: EngineClient;
  readonly commitmentHex: string;
  readonly pairingId: string;
}

/**
 * Client-side UI consistency registry for candidates returned by
 * `inspectEngineDevicePairing`.
 *
 * Inside the Rust engine, `exec_inspect_pairing` performs the cryptographic
 * verification (self-signature, commitment against the scanned `pairingToken`,
 * and SAS derivation) and pins the verified candidate's full public keys and
 * nonce in `AuthRuntimeScratch`; `exec_approve_pairing` consumes only that
 * pinned scratch entry and never re-fetches keys from the server.
 *
 * This registry ensures an engine-inspected candidate can never be handed to
 * legacy `tearleads.devices.approvePairing` (if `EngineProvider` closes
 * between inspect and approve) or approved against a different `EngineClient`
 * or mutated candidate fields.
 */
const engineInspectedCandidates = new WeakMap<
  DevicePairingCandidate,
  EngineInspectedCandidateBinding
>();

export function isEnginePairingCandidate(
  candidate: DevicePairingCandidate,
): boolean {
  return engineInspectedCandidates.has(candidate);
}

export async function startEngineDevicePairing(
  client: EngineClient,
  descriptor?: UserDeviceDescriptor | undefined,
): Promise<StartDevicePairingOutcome> {
  try {
    const claimToken = generateEngineClaimToken();
    const mappedDescriptor = mapDeviceDescriptorInput(descriptor);
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      ...(mappedDescriptor ? { descriptor: mappedDescriptor } : {}),
      operation: "startDevicePairing",
    });
    const pairingId = readNonEmptyString(readRecordField(data, "pairingId"));
    const sasCode = readNonEmptyString(readRecordField(data, "sasCode"));
    const token = readNonEmptyString(readRecordField(data, "pairingToken"));
    const expiresAt = readNonEmptyString(readRecordField(data, "expiresAt"));
    if (!pairingId || !sasCode || !token || !expiresAt) {
      return {
        reason: "Incomplete pairing response from engine.",
        status: "unavailable",
      };
    }
    return {
      pairing: { expiresAt, pairingId, sasCode, token },
      status: "started",
    };
  } catch (error: unknown) {
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

export type EnginePollDevicePairingOutcome =
  | PollDevicePairingOutcome
  | {
      readonly rootIdentity?: RootPublicIdentity | undefined;
      readonly signingFingerprint: string;
      readonly status: "approved";
      readonly userId: string;
    };

export async function pollEngineDevicePairing(
  client: EngineClient,
  pairingId: string,
): Promise<EnginePollDevicePairingOutcome> {
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      operation: "pollDevicePairingStatus",
      pairingId,
    });
    const status = readNonEmptyString(readRecordField(data, "status"));
    if (status === "expired") {
      return { status: "expired" };
    }
    if (status === "approved") {
      const userId = readNonEmptyString(readRecordField(data, "userId"));
      const signingFingerprint = readNonEmptyString(
        readRecordField(data, "rootSigningKeyFingerprint"),
      );
      if (userId && signingFingerprint) {
        const rootIdentity = extractApprovedRootIdentity(
          data,
          signingFingerprint,
        );
        return {
          ...(rootIdentity ? { rootIdentity } : {}),
          signingFingerprint,
          status: "approved",
          userId,
        };
      }
    }
    return {
      expiresAt: readNonEmptyString(readRecordField(data, "expiresAt")) ?? "",
      status: "pending",
    };
  } catch (error: unknown) {
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

export async function cancelEngineDevicePairing(
  client: EngineClient,
  pairingId: string,
): Promise<void> {
  await runEngineRemoteAuthWorkflow(client, {
    operation: "cancelDevicePairing",
    pairingId,
  }).catch(() => undefined);
}

export async function finishEngineDevicePairing(
  client: EngineClient,
  tearleads: Tearleads,
  pairingId: string,
  signingFingerprint: string,
  options?: FinishDevicePairingOptions | undefined,
  pairingSessionHandoff?: Readonly<Record<string, unknown>> | null | undefined,
  apiBaseUrl?: string | undefined,
): Promise<FinishDevicePairingOutcome> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const claimToken = generateEngineClaimToken();
  const twoFactor = mapSessionTwoFactorInput(options?.twoFactor);
  let data: Readonly<Record<string, unknown>>;
  try {
    if (apiBaseUrl) {
      await ensureUnauthenticatedEngineSyncActive(
        client,
        apiBaseUrl,
        signingFingerprint,
      );
    }
    data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      installSession: true,
      operation: "finishDevicePairing",
      pairingId,
      ...(pairingSessionHandoff ? { pairingSessionHandoff } : {}),
      ...(twoFactor ? { twoFactor } : {}),
    });
  } catch (error: unknown) {
    translateEngineAuthError(error);
  }
  if (!sameSignIn() || tearleads.identity.snapshot !== identitySnapshot) {
    return {
      reason: "Identity changed before device pairing completed.",
      status: "unavailable",
    };
  }
  const deviceId = readNonEmptyString(readRecordField(data, "deviceId"));
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  if (!deviceId || !userId) {
    return {
      reason: "Could not complete device pairing.",
      status: "unavailable",
    };
  }
  if (tearleads.identity.signingFingerprint !== signingFingerprint) {
    const signingPublicKeyBase64 = readNonEmptyString(
      readRecordField(data, "rootSigningPublicKeyBase64"),
    );
    const encapsulationPublicKeyBase64 = readNonEmptyString(
      readRecordField(data, "rootEncapsulationPublicKeyBase64"),
    );
    if (!signingPublicKeyBase64 || !encapsulationPublicKeyBase64) {
      return {
        reason:
          "Paired device root identity keys are not loaded on this device.",
        status: "unavailable",
      };
    }
    await tearleads.identity.setDeviceBackedIdentity({
      encapsulationPublicKey: base64ToBytes(encapsulationPublicKeyBase64),
      signingFingerprint,
      signingPublicKey: base64ToBytes(signingPublicKeyBase64),
    });
  }
  if (!applyAuthenticatedEngineSession(tearleads, data)) {
    return {
      reason: "Could not complete device pairing.",
      status: "unavailable",
    };
  }
  return {
    deviceId,
    signingFingerprint,
    status: "paired",
    userId,
  };
}

export async function inspectEngineDevicePairing(
  client: EngineClient,
  pairingToken: string,
): Promise<InspectDevicePairingOutcome> {
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      operation: "inspectDevicePairing",
      pairingToken,
    });
    const pairingId = readNonEmptyString(readRecordField(data, "pairingId"));
    const deviceId = readNonEmptyString(readRecordField(data, "deviceId"));
    const commitmentHex = readNonEmptyString(
      readRecordField(data, "commitmentHex"),
    );
    const sasCode = readNonEmptyString(readRecordField(data, "sasCode"));
    const expiresAt = readNonEmptyString(readRecordField(data, "expiresAt"));
    if (!pairingId || !deviceId || !commitmentHex || !sasCode || !expiresAt) {
      return { status: "invalid_token" };
    }
    // The Rust engine verified the candidate's self-signature, commitment, and
    // SAS locally and pinned the real public keys and pairing nonce in its
    // scratch map. Keep `signingPublicKey`, `encapsulationPublicKey`, and
    // `pairingNonceHex` empty rather than placing fingerprints into key
    // fields; `isEnginePairingCandidate` blocks passing this object to legacy
    // `approvePairing`.
    const candidate: DevicePairingCandidate = {
      commitmentHex,
      deviceId,
      encapsulationPublicKey: "",
      expiresAt,
      pairingId,
      pairingNonceHex: "",
      reportedDescriptor: parseEngineDeviceDescriptor(
        readRecordField(data, "descriptor"),
      ),
      sasCode,
      signingPublicKey: "",
    };
    engineInspectedCandidates.set(candidate, {
      client,
      commitmentHex,
      pairingId,
    });
    return { candidate, status: "ready" };
  } catch (error: unknown) {
    if (error instanceof EngineRemoteWorkflowError) {
      if (error.status === 404 || error.errorCode === "not_found") {
        return { status: "not_found" };
      }
      if (error.errorCode === "invalid_token") {
        return { status: "invalid_token" };
      }
    }
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

export async function approveEngineDevicePairing(
  client: EngineClient,
  tearleads: Tearleads,
  candidate: DevicePairingCandidate,
  options?: ApproveDevicePairingOptions | undefined,
): Promise<ApproveDevicePairingOutcome> {
  const userId = tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !rootPub) {
    return {
      reason: "Approving a device requires a signed-in identity.",
      status: "unavailable",
    };
  }
  const binding = engineInspectedCandidates.get(candidate);
  if (
    !binding ||
    binding.client !== client ||
    binding.pairingId !== candidate.pairingId ||
    binding.commitmentHex !== candidate.commitmentHex
  ) {
    return {
      reason: "Pairing candidate must be inspected by the active engine first.",
      status: "unavailable",
    };
  }
  const rootActor = resolveMutationActor(tearleads.identity);
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      actor: rootActor ?? { kind: "enrolledDevice" },
      ...(options?.label ? { label: options.label } : {}),
      operation: "approveDevicePairing",
      pairingId: candidate.pairingId,
      rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
      rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
      userId,
    });
    engineInspectedCandidates.delete(candidate);
    return {
      deviceId:
        readNonEmptyString(readRecordField(data, "deviceId")) ??
        candidate.deviceId,
      status: "approved",
    };
  } catch (error: unknown) {
    if (error instanceof EngineRemoteWorkflowError && error.status === 404) {
      return { status: "not_found" };
    }
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

export async function recoverEngineWithSeedPhrase(
  client: EngineClient,
  tearleads: Tearleads,
  seedPhrase: string,
  options?: RecoverWithSeedPhraseOptions | undefined,
): Promise<RecoverWithSeedPhraseOutcome> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const claimToken = generateEngineClaimToken();
  const twoFactor = mapSessionTwoFactorInput(options?.twoFactor);
  const mappedDescriptor = mapDeviceDescriptorInput(options?.descriptor);
  let data: Readonly<Record<string, unknown>>;
  try {
    data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      ...(mappedDescriptor ? { descriptor: mappedDescriptor } : {}),
      installSession: true,
      ...(options?.label ? { label: options.label } : {}),
      operation: "recoverWithSeedPhrase",
      ...(options?.removeOtherDevices !== undefined
        ? { removeOtherDevices: options.removeOtherDevices }
        : {}),
      seedPhrase,
      ...(twoFactor ? { twoFactor } : {}),
    });
  } catch (error: unknown) {
    translateEngineAuthError(error);
  }
  if (!sameSignIn() || tearleads.identity.snapshot !== identitySnapshot) {
    return {
      reason: "Identity changed before seed-phrase recovery completed.",
      status: "unavailable",
    };
  }
  if (readRecordField(data, "status") === "invalid_seed_phrase") {
    return { status: "invalid_seed_phrase" };
  }
  const deviceId = readNonEmptyString(readRecordField(data, "deviceId"));
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  const signingFingerprint = readNonEmptyString(
    readRecordField(data, "rootSigningKeyFingerprint"),
  );
  if (
    readRecordField(data, "status") !== "recovered" ||
    !deviceId ||
    !userId ||
    !signingFingerprint ||
    !applyAuthenticatedEngineSession(tearleads, data)
  ) {
    return {
      reason: "Could not recover account with seed phrase.",
      status: "unavailable",
    };
  }
  const removedDeviceCount = readRecordField(data, "removedDeviceCount");
  return {
    deviceId,
    removedDeviceCount:
      typeof removedDeviceCount === "number" ? removedDeviceCount : 0,
    signingFingerprint,
    status: "recovered",
    userId,
  };
}

/**
 * Orchestrates seed-phrase recovery in `rust-engine` mode: installs the
 * derived device-backed public identity so `AppRuntimeLifecycleProvider` opens
 * the target fingerprint's engine database, waits for schema readiness, runs
 * `recoverEngineWithSeedPhrase` without ever falling back to legacy SQLite,
 * and rolls back fresh-install identity state on any refusal or error.
 */
export async function runRustEngineSeedPhraseRecovery(input: {
  readonly clearDatabase?: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly getEngineClient?:
    | ((expectedSigningFingerprint?: string) => EngineClient | null)
    | undefined;
  readonly options?: RecoverWithSeedPhraseOptions | undefined;
  readonly rootIdentity: RootPublicIdentity;
  readonly seedPhrase: string;
  readonly tearleads: Tearleads;
}): Promise<RecoverWithSeedPhraseOutcome> {
  const {
    clearDatabase,
    ensureIdentityDatabaseReady,
    getEngineClient,
    options,
    rootIdentity,
    seedPhrase,
    tearleads,
  } = input;
  const { signingFingerprint } = rootIdentity;
  const hadExistingIdentity = tearleads.identity.signingFingerprint !== null;
  const rollbackFreshIdentity = () => {
    if (!hadExistingIdentity) {
      tearleads.identity.destroy();
      clearDatabase?.();
    }
  };
  try {
    if (!hadExistingIdentity) {
      await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
    }
    await ensureIdentityDatabaseReady(signingFingerprint);
    const activeEngineClient = getEngineClient?.(signingFingerprint) ?? null;
    if (!activeEngineClient) {
      rollbackFreshIdentity();
      return {
        reason: "Local database engine is not ready for seed-phrase recovery.",
        status: "unavailable",
      };
    }
    const outcome = await recoverEngineWithSeedPhrase(
      activeEngineClient,
      tearleads,
      seedPhrase,
      options,
    );
    if (outcome.status !== "recovered") {
      rollbackFreshIdentity();
      return outcome;
    }
    if (hadExistingIdentity && tearleads.identity.signingKeyPair !== null) {
      await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
    }
    return outcome;
  } catch (error: unknown) {
    rollbackFreshIdentity();
    throw error;
  }
}
