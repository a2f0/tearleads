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
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
  mapSessionTwoFactorInput,
  translateEngineAuthError,
} from "./engineAuthSessionHelpers";
import {
  applySessionAndDropWorkerRootKeys,
  extractApprovedRootIdentity,
  offerDeviceActor,
  parseEngineDeviceDescriptor,
  resolveRootPublicKeys,
} from "./engineDeviceIdentityHelpers";
import {
  DEVICE_STILL_REGISTERED_REASON,
  isDeviceStillRegistered,
} from "./engineDevicePairingStart";
import { updateEngineDeviceDescriptor } from "./engineDevicesAndTwoFactor";
import { runWithOptionalEngineRootIdentity } from "./engineOpenIdentity";
import {
  runRustEngineSeedPhraseRecoveryWith,
  type SeedPhraseAccount,
} from "./engineSeedRecoveryOrchestrator";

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
 * `tearleads.devices.approvePairing` (if `EngineProvider` closes between
 * inspect and approve) or approved against a different `EngineClient` or
 * mutated candidate fields.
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
    data = await runEngineRemoteAuthWorkflow(
      client,
      {
        claimToken,
        installSession: true,
        operation: "finishDevicePairing",
        pairingId,
        ...(pairingSessionHandoff ? { pairingSessionHandoff } : {}),
        ...(twoFactor ? { twoFactor } : {}),
      },
      {
        beforeStart: apiBaseUrl
          ? () =>
              ensureUnauthenticatedEngineSyncActive(
                client,
                apiBaseUrl,
                signingFingerprint,
              )
          : undefined,
      },
    );
  } catch (error: unknown) {
    if (isDeviceStillRegistered(error)) {
      return { reason: DEVICE_STILL_REGISTERED_REASON, status: "unavailable" };
    }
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
    const rootIdentity = extractApprovedRootIdentity(data, signingFingerprint);
    if (!rootIdentity) {
      return {
        reason:
          "Paired device root identity keys are not loaded on this device.",
        status: "unavailable",
      };
    }
    await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
  }
  if (!(await applySessionAndDropWorkerRootKeys(client, tearleads, data))) {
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
    // fields; `isEnginePairingCandidate` blocks passing this object to the
    // shell `approvePairing` facade.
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

/**
 * The engine adds the device with what it reported about itself. A correction by
 * the approver is written after that, as one from the Devices list is.
 */
async function saveCorrectedDescriptor(
  client: EngineClient,
  tearleads: Tearleads,
  { deviceId, reportedDescriptor }: DevicePairingCandidate,
  descriptor: ApproveDevicePairingOptions["descriptor"],
): Promise<string | null> {
  if (
    descriptor === undefined ||
    (descriptor?.platform === reportedDescriptor?.platform &&
      descriptor?.os === reportedDescriptor?.os)
  ) {
    return null;
  }
  const outcome = await updateEngineDeviceDescriptor(
    client,
    tearleads,
    deviceId,
    descriptor,
  );
  if (outcome.status === "updated") return null;
  return outcome.status === "not_active"
    ? "The device is no longer active."
    : outcome.reason;
}

export async function approveEngineDevicePairing(
  client: EngineClient,
  tearleads: Tearleads,
  candidate: DevicePairingCandidate,
  options?: ApproveDevicePairingOptions | undefined,
): Promise<ApproveDevicePairingOutcome> {
  const userId = tearleads.session.userId;
  const identitySnapshot = tearleads.identity.snapshot;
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
  try {
    const actor = await offerDeviceActor(identitySnapshot);
    const data = await runWithOptionalEngineRootIdentity(
      client,
      identitySnapshot,
      actor.kind === "root",
      () => tearleads.identity.snapshot === identitySnapshot,
      (hooks) =>
        runEngineRemoteAuthWorkflow(
          client,
          {
            actor,
            ...(options?.label ? { label: options.label } : {}),
            operation: "approveDevicePairing",
            pairingId: candidate.pairingId,
            rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
            rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
            userId,
          },
          hooks,
        ),
    );
    engineInspectedCandidates.delete(candidate);
    const descriptorError = await saveCorrectedDescriptor(
      client,
      tearleads,
      candidate,
      options?.descriptor,
    );
    return {
      deviceId:
        readNonEmptyString(readRecordField(data, "deviceId")) ??
        candidate.deviceId,
      status: "approved",
      ...(descriptorError ? { descriptorError } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof EngineRemoteWorkflowError && error.status === 404) {
      return { status: "not_found" };
    }
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

/**
 * Has the engine recover `account`, and makes it the account of this page. The page
 * gets its public keys alone: the private ones stay in the engine.
 */
export async function recoverEngineWithSeedPhrase(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  account: SeedPhraseAccount,
  options?: RecoverWithSeedPhraseOptions | undefined,
): Promise<RecoverWithSeedPhraseOutcome> {
  const { rootIdentity, seedPhrase } = account;
  const { signingFingerprint } = rootIdentity;
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const claimToken = generateEngineClaimToken();
  const twoFactor = mapSessionTwoFactorInput(options?.twoFactor);
  const mappedDescriptor = mapDeviceDescriptorInput(options?.descriptor);
  let data: Readonly<Record<string, unknown>>;
  try {
    data = await runEngineRemoteAuthWorkflow(
      client,
      {
        claimToken,
        ...(mappedDescriptor ? { descriptor: mappedDescriptor } : {}),
        expectedRootFingerprint: signingFingerprint,
        installSession: true,
        ...(options?.label ? { label: options.label } : {}),
        operation: "recoverWithSeedPhrase",
        ...(options?.removeOtherDevices !== undefined
          ? { removeOtherDevices: options.removeOtherDevices }
          : {}),
        seedPhrase,
        ...(twoFactor ? { twoFactor } : {}),
      },
      {
        beforeStart: apiBaseUrl
          ? () =>
              // A sign-in that was refused or left can have logged the engine out
              // while this recovery waited in the exclusive workflow queue.
              ensureUnauthenticatedEngineSyncActive(
                client,
                apiBaseUrl,
                signingFingerprint,
              )
          : undefined,
      },
    );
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
  if (
    readRecordField(data, "status") !== "recovered" ||
    readRecordField(data, "rootSigningKeyFingerprint") !== signingFingerprint ||
    !deviceId ||
    !userId
  ) {
    return {
      reason: "Could not recover account with seed phrase.",
      status: "unavailable",
    };
  }
  if (
    tearleads.identity.signingFingerprint !== signingFingerprint ||
    tearleads.identity.signingKeyPair !== null
  ) {
    await tearleads.identity.setDeviceBackedIdentity(rootIdentity);
  }
  if (!(await applySessionAndDropWorkerRootKeys(client, tearleads, data))) {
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

export function runRustEngineSeedPhraseRecovery(input: {
  readonly apiBaseUrl: string | undefined;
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
  return runRustEngineSeedPhraseRecoveryWith(
    recoverEngineWithSeedPhrase,
    input,
  );
}
