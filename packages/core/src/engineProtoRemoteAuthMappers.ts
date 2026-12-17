import type { MessageInitShape } from "@bufbuild/protobuf";
import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import {
  decodeSecretBytes,
  encodeRemoteDeviceActor,
  encodeRemoteDeviceDescriptor,
  encodeRemoteRootKeys,
  encodeRemoteSystemContainers,
  encodeRemoteTwoFactorInput,
  TWO_FACTOR_METHOD_MAP,
} from "./engineProtoRemoteAuthShared";
import { encodeRequiredEnum } from "./engineProtoRemoteMappers";
import { zeroizeBuffers } from "./engineProtoSyncMappers";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteTwoFactorInput,
} from "./engineRemoteWorkflowTypes";
import {
  RemoteAuthWorkflowOperation,
  type RemoteAuthWorkflowRequestSchema,
} from "./generated/tearleads/engine/v1/remote_pb";

type AuthReqInit = Exclude<
  MessageInitShape<typeof RemoteAuthWorkflowRequestSchema>,
  { readonly $typeName: "tearleads.engine.v1.RemoteAuthWorkflowRequest" }
>;

function assertUnreachableAuthOp(value: never): never {
  throw new Error(`Unsupported remoteAuthWorkflow operation: ${String(value)}`);
}

const AUTH_OPERATION_TABLE: Readonly<
  Record<
    EngineRemoteAuthWorkflowInput["operation"],
    RemoteAuthWorkflowOperation
  >
> = {
  approveDevicePairing: RemoteAuthWorkflowOperation.APPROVE_DEVICE_PAIRING,
  cancelDevicePairing: RemoteAuthWorkflowOperation.CANCEL_DEVICE_PAIRING,
  deviceStateRead: RemoteAuthWorkflowOperation.DEVICE_STATE_READ,
  enrollDevice: RemoteAuthWorkflowOperation.ENROLL_DEVICE,
  exportPairingSession: RemoteAuthWorkflowOperation.EXPORT_PAIRING_SESSION,
  finishDevicePairing: RemoteAuthWorkflowOperation.FINISH_DEVICE_PAIRING,
  inspectDevicePairing: RemoteAuthWorkflowOperation.INSPECT_DEVICE_PAIRING,
  listDevices: RemoteAuthWorkflowOperation.LIST_DEVICES,
  listSessions: RemoteAuthWorkflowOperation.LIST_SESSIONS,
  login: RemoteAuthWorkflowOperation.LOGIN,
  logout: RemoteAuthWorkflowOperation.LOGOUT,
  pollDevicePairingStatus:
    RemoteAuthWorkflowOperation.POLL_DEVICE_PAIRING_STATUS,
  recoverWithSeedPhrase: RemoteAuthWorkflowOperation.RECOVER_WITH_SEED_PHRASE,
  register: RemoteAuthWorkflowOperation.REGISTER,
  removeDevice: RemoteAuthWorkflowOperation.REMOVE_DEVICE,
  renameDevice: RemoteAuthWorkflowOperation.RENAME_DEVICE,
  revokeSession: RemoteAuthWorkflowOperation.REVOKE_SESSION,
  rotateDeviceKeyEpoch: RemoteAuthWorkflowOperation.ROTATE_DEVICE_KEY_EPOCH,
  startDevicePairing: RemoteAuthWorkflowOperation.START_DEVICE_PAIRING,
  twoFactorDisable: RemoteAuthWorkflowOperation.TWO_FACTOR_DISABLE,
  twoFactorEnable: RemoteAuthWorkflowOperation.TWO_FACTOR_ENABLE,
  twoFactorRegenerateRecoveryCodes:
    RemoteAuthWorkflowOperation.TWO_FACTOR_REGENERATE_RECOVERY_CODES,
  twoFactorSetup: RemoteAuthWorkflowOperation.TWO_FACTOR_SETUP,
  twoFactorStatus: RemoteAuthWorkflowOperation.TWO_FACTOR_STATUS,
  updateDeviceDescriptor: RemoteAuthWorkflowOperation.UPDATE_DEVICE_DESCRIPTOR,
};

const AUTH_OPERATION_MAP: ReadonlyMap<string, RemoteAuthWorkflowOperation> =
  new Map(Object.entries(AUTH_OPERATION_TABLE));

function applyCommonTwoFactorFields(
  req: AuthReqInit,
  input: {
    readonly installSession?: boolean;
    readonly twoFactor?: EngineRemoteTwoFactorInput;
    readonly twoFactorDeviceToken?: string;
  },
): void {
  if (input.installSession !== undefined) {
    req.installSession = input.installSession;
  }
  if (input.twoFactor !== undefined) {
    req.twoFactor = encodeRemoteTwoFactorInput(input.twoFactor);
  }
  if (input.twoFactorDeviceToken !== undefined) {
    req.twoFactorDeviceToken = input.twoFactorDeviceToken;
  }
}

function applyDeviceTargetCommon(
  req: AuthReqInit,
  input: {
    readonly userId: string;
    readonly rootSigningPublicKeyBase64: string;
    readonly rootRecoveryPublicKeyBase64: string;
    readonly actor?: EngineRemoteDeviceActorInput;
  },
  secrets: Uint8Array[],
): void {
  req.userId = input.userId;
  req.signingPublicKey = decodeCanonicalBase64Bytes(
    input.rootSigningPublicKeyBase64,
    "rootSigningPublicKeyBase64",
  );
  req.recoveryPublicKey = decodeCanonicalBase64Bytes(
    input.rootRecoveryPublicKeyBase64,
    "rootRecoveryPublicKeyBase64",
  );
  if (input.actor !== undefined) {
    req.actor = encodeRemoteDeviceActor(input.actor, secrets);
  }
}

function applyLoginFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    { readonly operation: "login" }
  >,
  secrets: Uint8Array[],
): void {
  applyCommonTwoFactorFields(req, input);
  if (input.userId !== undefined) req.userId = input.userId;
  if (input.challengeHex !== undefined) req.challengeHex = input.challengeHex;
  if (input.useEnrolledDeviceKey) {
    req.useEnrolledDeviceKey = true;
    if (input.rootSigningKeyFingerprint !== undefined) {
      req.rootSigningKeyFingerprint = input.rootSigningKeyFingerprint;
    }
    return;
  }
  req.useEnrolledDeviceKey = false;
  applySigningKeypair(
    req,
    input.signingPublicKeyBase64,
    "signingPublicKeyBase64",
    input.signingSecretKeyBase64,
    "signingSecretKeyBase64",
    secrets,
  );
}

function applyRegisterFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    { readonly operation: "register" }
  >,
  secrets: Uint8Array[],
): void {
  req.acceptedLegalTermsVersion = input.acceptedLegalTermsVersion;
  req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
  req.systemContainers = encodeRemoteSystemContainers(input.systemContainers);
  if (input.userId !== undefined) req.userId = input.userId;
  if (input.rootContainerId !== undefined) {
    req.rootContainerId = input.rootContainerId;
  }
  if (input.deviceLabel !== undefined) req.label = input.deviceLabel;
  if (input.deviceDescriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(input.deviceDescriptor);
  }
  if (input.organizationProfileName !== undefined) {
    req.organizationProfileName = input.organizationProfileName;
  }
  if (input.rosterProfileNickname !== undefined) {
    req.rosterProfileNickname = input.rosterProfileNickname;
  }
}

function applyRecoveryFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    { readonly operation: "recoverWithSeedPhrase" }
  >,
): void {
  applyCommonTwoFactorFields(req, input);
  req.removeOtherDevices = input.removeOtherDevices ?? false;
  req.seedPhrase = input.seedPhrase;
  if (input.label !== undefined) req.label = input.label;
  if (input.descriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
  }
  if (input.expectedRootFingerprint !== undefined) {
    req.expectedRootFingerprint = input.expectedRootFingerprint;
  }
}

function applyPairingFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    {
      readonly operation:
        | "startDevicePairing"
        | "pollDevicePairingStatus"
        | "cancelDevicePairing"
        | "exportPairingSession"
        | "finishDevicePairing"
        | "inspectDevicePairing"
        | "approveDevicePairing";
    }
  >,
  secrets: Uint8Array[],
): void {
  switch (input.operation) {
    case "startDevicePairing":
      if (input.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
      }
      return;
    case "pollDevicePairingStatus":
    case "cancelDevicePairing":
    case "exportPairingSession":
      req.pairingId = input.pairingId;
      return;
    case "finishDevicePairing":
      applyCommonTwoFactorFields(req, input);
      req.pairingId = input.pairingId;
      if (input.pairingSessionHandoff !== undefined) {
        req.pairingSessionHandoffJson = JSON.stringify(
          input.pairingSessionHandoff,
        );
      }
      return;
    case "inspectDevicePairing":
      req.pairingToken = input.pairingToken;
      return;
    case "approveDevicePairing":
      applyDeviceTargetCommon(req, input, secrets);
      req.pairingId = input.pairingId;
      if (input.label !== undefined) req.label = input.label;
      return;
    default:
      assertUnreachableAuthOp(input);
  }
}

function applyDescriptorUpdate(
  req: AuthReqInit,
  descriptor: EngineRemoteDeviceDescriptorInput | null | undefined,
): void {
  if (descriptor === null) {
    req.clearDescriptor = true;
  } else if (descriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(descriptor);
  }
}

function applyDeviceMgmtFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    {
      readonly operation:
        | "deviceStateRead"
        | "enrollDevice"
        | "listDevices"
        | "renameDevice"
        | "updateDeviceDescriptor"
        | "removeDevice"
        | "rotateDeviceKeyEpoch";
    }
  >,
  secrets: Uint8Array[],
): void {
  switch (input.operation) {
    case "deviceStateRead":
      applyDeviceTargetCommon(req, input, secrets);
      req.selfPinRoot = input.selfPinRoot ?? false;
      req.useCachedEnrollment = input.useCachedEnrollment ?? false;
      return;
    case "enrollDevice":
      req.userId = input.userId;
      req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
      if (input.label !== undefined) req.label = input.label;
      if (input.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
      }
      return;
    case "listDevices":
      applyDeviceTargetCommon(req, input, secrets);
      if (input.currentDeviceId !== undefined) {
        req.currentDeviceId = input.currentDeviceId;
      }
      if (input.unwrapSecretKeyBase64 !== undefined) {
        req.unwrapSecretKey = decodeSecretBytes(
          input.unwrapSecretKeyBase64,
          "unwrapSecretKeyBase64",
          secrets,
        );
      }
      return;
    case "renameDevice":
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
      if (input.newLabel !== undefined) req.label = input.newLabel;
      return;
    case "updateDeviceDescriptor":
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
      applyDescriptorUpdate(req, input.descriptor);
      return;
    case "removeDevice":
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
      return;
    case "rotateDeviceKeyEpoch":
      applyDeviceTargetCommon(req, input, secrets);
      return;
    default:
      assertUnreachableAuthOp(input);
  }
}

function applySigningKeypair(
  req: AuthReqInit,
  publicKeyBase64: string,
  publicKeyField: string,
  secretKeyBase64: string,
  secretKeyField: string,
  secrets: Uint8Array[],
): void {
  req.signingPublicKey = decodeCanonicalBase64Bytes(
    publicKeyBase64,
    publicKeyField,
  );
  req.signingSecretKey = decodeSecretBytes(
    secretKeyBase64,
    secretKeyField,
    secrets,
  );
}

function applyRootSigningKeypair(
  req: AuthReqInit,
  input: {
    readonly rootSigningPublicKeyBase64: string;
    readonly rootSigningSecretKeyBase64: string;
  },
  secrets: Uint8Array[],
): void {
  applySigningKeypair(
    req,
    input.rootSigningPublicKeyBase64,
    "rootSigningPublicKeyBase64",
    input.rootSigningSecretKeyBase64,
    "rootSigningSecretKeyBase64",
    secrets,
  );
}

function applyTwoFactorOrSessionFields(
  req: AuthReqInit,
  input: Extract<
    EngineRemoteAuthWorkflowInput,
    {
      readonly operation:
        | "twoFactorStatus"
        | "twoFactorSetup"
        | "twoFactorEnable"
        | "twoFactorDisable"
        | "twoFactorRegenerateRecoveryCodes"
        | "listSessions"
        | "revokeSession";
    }
  >,
  secrets: Uint8Array[],
): void {
  switch (input.operation) {
    case "twoFactorStatus":
    case "listSessions":
      return;
    case "twoFactorSetup":
      applyRootSigningKeypair(req, input, secrets);
      return;
    case "twoFactorEnable":
      applyRootSigningKeypair(req, input, secrets);
      req.rememberDevice = input.rememberDevice ?? false;
      req.setupChallenge = input.setupChallenge;
      req.twoFactorCode = input.totpCode;
      return;
    case "twoFactorDisable":
    case "twoFactorRegenerateRecoveryCodes":
      req.twoFactorCode = input.code;
      req.twoFactorMethod = encodeRequiredEnum(
        input.method,
        TWO_FACTOR_METHOD_MAP,
        "two-factor method",
      );
      return;
    case "revokeSession":
      req.sessionId = input.sessionId;
      return;
    default:
      assertUnreachableAuthOp(input);
  }
}

function applyAuthOpFields(
  req: AuthReqInit,
  input: EngineRemoteAuthWorkflowInput,
  secrets: Uint8Array[],
): void {
  switch (input.operation) {
    case "login":
      applyLoginFields(req, input, secrets);
      return;
    case "logout":
      return;
    case "register":
      applyRegisterFields(req, input, secrets);
      return;
    case "recoverWithSeedPhrase":
      applyRecoveryFields(req, input);
      return;
    case "startDevicePairing":
    case "pollDevicePairingStatus":
    case "cancelDevicePairing":
    case "exportPairingSession":
    case "finishDevicePairing":
    case "inspectDevicePairing":
    case "approveDevicePairing":
      applyPairingFields(req, input, secrets);
      return;
    case "deviceStateRead":
    case "enrollDevice":
    case "listDevices":
    case "renameDevice":
    case "updateDeviceDescriptor":
    case "removeDevice":
    case "rotateDeviceKeyEpoch":
      applyDeviceMgmtFields(req, input, secrets);
      return;
    case "twoFactorStatus":
    case "twoFactorSetup":
    case "twoFactorEnable":
    case "twoFactorDisable":
    case "twoFactorRegenerateRecoveryCodes":
    case "listSessions":
    case "revokeSession":
      applyTwoFactorOrSessionFields(req, input, secrets);
      return;
    default:
      assertUnreachableAuthOp(input);
  }
}

export function buildRemoteAuthWorkflowRequest(
  input: EngineRemoteAuthWorkflowInput,
): {
  readonly request: MessageInitShape<typeof RemoteAuthWorkflowRequestSchema>;
  readonly secrets: Uint8Array[];
} {
  const secrets: Uint8Array[] = [];
  try {
    const request: AuthReqInit = {
      ...(input.claimToken !== undefined
        ? { claimToken: input.claimToken }
        : {}),
      ...(input.nowIso !== undefined ? { nowIso: input.nowIso } : {}),
      operation: encodeRequiredEnum(
        input.operation,
        AUTH_OPERATION_MAP,
        "remoteAuthWorkflow operation",
      ),
    };
    applyAuthOpFields(request, input, secrets);
    return { request, secrets };
  } catch (err: unknown) {
    zeroizeBuffers(secrets);
    throw err;
  }
}
