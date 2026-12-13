import type {
  ApproveDevicePairingOptions,
  ApproveDevicePairingOutcome,
  DevicePairingCandidate,
  EngineClient,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  InspectDevicePairingOutcome,
  PollDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  StartDevicePairingOutcome,
  Tearleads,
  UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  applyAuthenticatedEngineSession,
  mapDeviceDescriptorInput,
  mapSessionTwoFactorInput,
  translateEngineAuthError,
} from "./engineAuthActions";
import {
  parseEngineDeviceDescriptor,
  resolveMutationActor,
  resolveRootPublicKeys,
} from "./engineDevicesAndTwoFactor";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

/**
 * Tracks the commitment verified by `inspectEngineDevicePairing` per client so
 * `approveEngineDevicePairing` refuses mismatched candidates before dispatch.
 * Inside the Rust engine, `exec_inspect_pairing` performs full local
 * self-signature, commitment, and SAS verification against the scanned
 * `pairingToken` and pins the verified candidate (with full public keys and
 * nonce) in `AuthRuntimeScratch`; `exec_approve_pairing` approves solely from
 * that pinned scratch entry and never re-fetches keys from the server.
 */
const inspectedCommitmentsByClient = new WeakMap<
  EngineClient,
  Map<string, string>
>();

function rememberInspectedCommitment(
  client: EngineClient,
  pairingId: string,
  commitmentHex: string,
): void {
  let map = inspectedCommitmentsByClient.get(client);
  if (!map) {
    map = new Map();
    inspectedCommitmentsByClient.set(client, map);
  }
  map.set(pairingId, commitmentHex);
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

export async function pollEngineDevicePairing(
  client: EngineClient,
  pairingId: string,
): Promise<PollDevicePairingOutcome> {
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
        return { signingFingerprint, status: "approved", userId };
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
): Promise<FinishDevicePairingOutcome> {
  const claimToken = generateEngineClaimToken();
  const twoFactor = mapSessionTwoFactorInput(options?.twoFactor);
  let data: Readonly<Record<string, unknown>>;
  try {
    data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      installSession: true,
      operation: "finishDevicePairing",
      pairingId,
      ...(twoFactor ? { twoFactor } : {}),
    });
  } catch (error: unknown) {
    translateEngineAuthError(error);
  }
  const deviceId = readNonEmptyString(readRecordField(data, "deviceId"));
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  if (
    !deviceId ||
    !userId ||
    !applyAuthenticatedEngineSession(tearleads, data)
  ) {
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
    // SAS locally and pinned the full keys and pairing nonce in its scratch
    // map; the UI only renders `sasCode`, `reportedDescriptor`, and expiry.
    rememberInspectedCommitment(client, pairingId, commitmentHex);
    const candidate: DevicePairingCandidate = {
      commitmentHex,
      deviceId,
      encapsulationPublicKey:
        readNonEmptyString(
          readRecordField(data, "encapsulationKeyFingerprint"),
        ) ?? "",
      expiresAt,
      pairingId,
      pairingNonceHex: "",
      reportedDescriptor: parseEngineDeviceDescriptor(
        readRecordField(data, "descriptor"),
      ),
      sasCode,
      signingPublicKey:
        readNonEmptyString(readRecordField(data, "signingKeyFingerprint")) ??
        "",
    };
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
  const expectedCommitment = inspectedCommitmentsByClient
    .get(client)
    ?.get(candidate.pairingId);
  if (
    expectedCommitment === undefined ||
    expectedCommitment !== candidate.commitmentHex
  ) {
    return {
      reason: "Pairing candidate commitment does not match inspected token.",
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
    inspectedCommitmentsByClient.get(client)?.delete(candidate.pairingId);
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
