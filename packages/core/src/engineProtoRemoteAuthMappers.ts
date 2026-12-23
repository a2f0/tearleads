import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import {
  decodeSecretBytes,
  decodeSigningKeyPair,
  encodeRemoteDeviceActor,
  encodeRemoteDeviceDescriptor,
  encodeRemoteRootKeys,
  encodeRemoteSystemContainers,
  encodeRemoteTwoFactorInput,
  TWO_FACTOR_METHOD_MAP,
} from "./engineProtoRemoteAuthShared";
import {
  assertNeverOperation,
  copyOptStringFields,
  encodeRequiredEnum,
  type ProtoInit,
  runRemoteWorkflowBuilder,
} from "./engineProtoRemoteMappers";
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

type AuthReqInit = ProtoInit<typeof RemoteAuthWorkflowRequestSchema>;
type AuthOp<K extends EngineRemoteAuthWorkflowInput["operation"]> = Extract<
  EngineRemoteAuthWorkflowInput,
  { readonly operation: K }
>;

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
  op: RemoteAuthWorkflowOperation,
  input: {
    readonly userId: string;
    readonly rootSigningPublicKeyBase64: string;
    readonly rootRecoveryPublicKeyBase64: string;
    readonly actor?: EngineRemoteDeviceActorInput;
  },
  secrets: Uint8Array[],
): void {
  req.operation = op;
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

function applyRootSigningKeypair(
  req: AuthReqInit,
  op: RemoteAuthWorkflowOperation,
  input: {
    readonly rootSigningPublicKeyBase64: string;
    readonly rootSigningSecretKeyBase64: string;
  },
  secrets: Uint8Array[],
): void {
  req.operation = op;
  Object.assign(
    req,
    decodeSigningKeyPair(
      input.rootSigningPublicKeyBase64,
      input.rootSigningSecretKeyBase64,
      "root",
      secrets,
    ),
  );
}

function applyLoginFields(
  req: AuthReqInit,
  input: AuthOp<"login">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteAuthWorkflowOperation.LOGIN;
  applyCommonTwoFactorFields(req, input);
  copyOptStringFields(req, input, ["userId", "challengeHex"]);
  if (input.useEnrolledDeviceKey) {
    req.useEnrolledDeviceKey = true;
    if (input.rootSigningKeyFingerprint !== undefined) {
      req.rootSigningKeyFingerprint = input.rootSigningKeyFingerprint;
    }
    return;
  }
  req.useEnrolledDeviceKey = false;
  Object.assign(
    req,
    decodeSigningKeyPair(
      input.signingPublicKeyBase64,
      input.signingSecretKeyBase64,
      "",
      secrets,
    ),
  );
}

function applyRegisterFields(
  req: AuthReqInit,
  input: AuthOp<"register">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteAuthWorkflowOperation.REGISTER;
  req.acceptedLegalTermsVersion = input.acceptedLegalTermsVersion;
  req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
  req.systemContainers = encodeRemoteSystemContainers(input.systemContainers);
  copyOptStringFields(req, input, [
    "userId",
    "rootContainerId",
    "organizationProfileName",
    "rosterProfileNickname",
  ]);
  if (input.deviceLabel !== undefined) req.label = input.deviceLabel;
  if (input.deviceDescriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(input.deviceDescriptor);
  }
}

function applyListDevicesFields(
  req: AuthReqInit,
  input: AuthOp<"listDevices">,
  secrets: Uint8Array[],
): void {
  applyDeviceTargetCommon(
    req,
    RemoteAuthWorkflowOperation.LIST_DEVICES,
    input,
    secrets,
  );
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
}

function applyEnrollDeviceFields(
  req: AuthReqInit,
  input: AuthOp<"enrollDevice">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteAuthWorkflowOperation.ENROLL_DEVICE;
  req.userId = input.userId;
  req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
  if (input.label !== undefined) req.label = input.label;
  if (input.descriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
  }
}

function applyFinishPairingFields(
  req: AuthReqInit,
  input: AuthOp<"finishDevicePairing">,
): void {
  req.operation = RemoteAuthWorkflowOperation.FINISH_DEVICE_PAIRING;
  applyCommonTwoFactorFields(req, input);
  req.pairingId = input.pairingId;
  if (input.pairingSessionHandoff !== undefined) {
    req.pairingSessionHandoffJson = JSON.stringify(input.pairingSessionHandoff);
  }
}

function applyRecoveryFields(
  req: AuthReqInit,
  input: AuthOp<"recoverWithSeedPhrase">,
): void {
  req.operation = RemoteAuthWorkflowOperation.RECOVER_WITH_SEED_PHRASE;
  applyCommonTwoFactorFields(req, input);
  req.removeOtherDevices = input.removeOtherDevices ?? false;
  req.seedPhrase = input.seedPhrase;
  copyOptStringFields(req, input, ["label", "expectedRootFingerprint"]);
  if (input.descriptor !== undefined) {
    req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
  }
}

function setSimpleAuthOp(
  req: AuthReqInit,
  op: RemoteAuthWorkflowOperation,
): void {
  req.operation = op;
}

function setPairingIdOp(
  req: AuthReqInit,
  op: RemoteAuthWorkflowOperation,
  pairingId: string,
): void {
  req.operation = op;
  req.pairingId = pairingId;
}

function setTwoFactorCodeOp(
  req: AuthReqInit,
  op: RemoteAuthWorkflowOperation,
  input: { readonly code: string; readonly method: "totp" | "recovery_code" },
): void {
  req.operation = op;
  req.twoFactorCode = input.code;
  req.twoFactorMethod = encodeRequiredEnum(
    input.method,
    TWO_FACTOR_METHOD_MAP,
    "two-factor method",
  );
}

function applyAuthCoreAndPairing(
  req: AuthReqInit,
  payload: EngineRemoteAuthWorkflowInput,
  secrets: Uint8Array[],
) {
  switch (payload.operation) {
    case "login":
      applyLoginFields(req, payload, secrets);
      return null;
    case "logout":
      setSimpleAuthOp(req, RemoteAuthWorkflowOperation.LOGOUT);
      return null;
    case "register":
      applyRegisterFields(req, payload, secrets);
      return null;
    case "recoverWithSeedPhrase":
      applyRecoveryFields(req, payload);
      return null;
    case "startDevicePairing":
      req.operation = RemoteAuthWorkflowOperation.START_DEVICE_PAIRING;
      if (payload.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(payload.descriptor);
      }
      if (payload.userId !== undefined) req.userId = payload.userId;
      return null;
    case "pollDevicePairingStatus":
      setPairingIdOp(
        req,
        RemoteAuthWorkflowOperation.POLL_DEVICE_PAIRING_STATUS,
        payload.pairingId,
      );
      return null;
    case "cancelDevicePairing":
      setPairingIdOp(
        req,
        RemoteAuthWorkflowOperation.CANCEL_DEVICE_PAIRING,
        payload.pairingId,
      );
      return null;
    case "exportPairingSession":
      setPairingIdOp(
        req,
        RemoteAuthWorkflowOperation.EXPORT_PAIRING_SESSION,
        payload.pairingId,
      );
      return null;
    case "finishDevicePairing":
      applyFinishPairingFields(req, payload);
      return null;
    case "inspectDevicePairing":
      req.operation = RemoteAuthWorkflowOperation.INSPECT_DEVICE_PAIRING;
      req.pairingToken = payload.pairingToken;
      return null;
    default:
      return payload;
  }
}

function applyAuthDevices(
  req: AuthReqInit,
  payload: NonNullable<ReturnType<typeof applyAuthCoreAndPairing>>,
  secrets: Uint8Array[],
) {
  switch (payload.operation) {
    case "approveDevicePairing":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.APPROVE_DEVICE_PAIRING,
        payload,
        secrets,
      );
      req.pairingId = payload.pairingId;
      copyOptStringFields(req, payload, ["label"]);
      return null;
    case "deviceStateRead":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.DEVICE_STATE_READ,
        payload,
        secrets,
      );
      req.selfPinRoot = Boolean(payload.selfPinRoot);
      req.useCachedEnrollment = Boolean(payload.useCachedEnrollment);
      return null;
    case "enrollDevice":
      applyEnrollDeviceFields(req, payload, secrets);
      return null;
    case "listDevices":
      applyListDevicesFields(req, payload, secrets);
      return null;
    case "renameDevice":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.RENAME_DEVICE,
        payload,
        secrets,
      );
      req.targetDeviceId = payload.targetDeviceId;
      if (payload.newLabel !== undefined) req.label = payload.newLabel;
      return null;
    case "updateDeviceDescriptor":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.UPDATE_DEVICE_DESCRIPTOR,
        payload,
        secrets,
      );
      req.targetDeviceId = payload.targetDeviceId;
      applyDescriptorUpdate(req, payload.descriptor);
      return null;
    case "removeDevice":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.REMOVE_DEVICE,
        payload,
        secrets,
      );
      req.targetDeviceId = payload.targetDeviceId;
      return null;
    case "rotateDeviceKeyEpoch":
      applyDeviceTargetCommon(
        req,
        RemoteAuthWorkflowOperation.ROTATE_DEVICE_KEY_EPOCH,
        payload,
        secrets,
      );
      return null;
    default:
      return payload;
  }
}

function applyAuthTwoFactorAndSessions(
  req: AuthReqInit,
  payload: NonNullable<ReturnType<typeof applyAuthDevices>>,
  secrets: Uint8Array[],
): void {
  switch (payload.operation) {
    case "twoFactorStatus":
      setSimpleAuthOp(req, RemoteAuthWorkflowOperation.TWO_FACTOR_STATUS);
      return;
    case "twoFactorSetup":
      applyRootSigningKeypair(
        req,
        RemoteAuthWorkflowOperation.TWO_FACTOR_SETUP,
        payload,
        secrets,
      );
      return;
    case "twoFactorEnable":
      applyRootSigningKeypair(
        req,
        RemoteAuthWorkflowOperation.TWO_FACTOR_ENABLE,
        payload,
        secrets,
      );
      req.rememberDevice = Boolean(payload.rememberDevice);
      req.setupChallenge = payload.setupChallenge;
      req.twoFactorCode = payload.totpCode;
      return;
    case "twoFactorDisable":
      setTwoFactorCodeOp(
        req,
        RemoteAuthWorkflowOperation.TWO_FACTOR_DISABLE,
        payload,
      );
      return;
    case "twoFactorRegenerateRecoveryCodes":
      setTwoFactorCodeOp(
        req,
        RemoteAuthWorkflowOperation.TWO_FACTOR_REGENERATE_RECOVERY_CODES,
        payload,
      );
      return;
    case "listSessions":
      setSimpleAuthOp(req, RemoteAuthWorkflowOperation.LIST_SESSIONS);
      return;
    case "revokeSession":
      req.operation = RemoteAuthWorkflowOperation.REVOKE_SESSION;
      req.sessionId = payload.sessionId;
      return;
    default:
      assertNeverOperation("remoteAuthWorkflow operation", payload);
  }
}

export function buildRemoteAuthWorkflowRequest(
  input: EngineRemoteAuthWorkflowInput,
) {
  return runRemoteWorkflowBuilder<AuthReqInit, EngineRemoteAuthWorkflowInput>(
    input,
    {},
    (req, payload, secrets) => {
      const afterCore = applyAuthCoreAndPairing(req, payload, secrets);
      if (afterCore === null) return;
      const afterDevices = applyAuthDevices(req, afterCore, secrets);
      if (afterDevices === null) return;
      applyAuthTwoFactorAndSessions(req, afterDevices, secrets);
    },
  );
}
