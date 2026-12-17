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
import {
  copyOptStringFields,
  createRemoteWorkflowBuilder,
  encodeRequiredEnum,
  type ProtoInit,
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

function applyPairingId(
  req: AuthReqInit,
  input: { readonly pairingId: string },
): void {
  req.pairingId = input.pairingId;
}

function applyTwoFactorCodeMethod(
  req: AuthReqInit,
  input: { readonly code: string; readonly method: "totp" | "recovery_code" },
): void {
  req.twoFactorCode = input.code;
  req.twoFactorMethod = encodeRequiredEnum(
    input.method,
    TWO_FACTOR_METHOD_MAP,
    "two-factor method",
  );
}

export const buildRemoteAuthWorkflowRequest = createRemoteWorkflowBuilder<
  RemoteAuthWorkflowOperation,
  AuthReqInit,
  EngineRemoteAuthWorkflowInput
>(
  RemoteAuthWorkflowOperation,
  "remoteAuthWorkflow operation",
  (base): AuthReqInit => base,
  {
    approveDevicePairing(req, input, secrets) {
      applyDeviceTargetCommon(req, input, secrets);
      req.pairingId = input.pairingId;
      if (input.label !== undefined) req.label = input.label;
    },
    cancelDevicePairing: applyPairingId,
    deviceStateRead(req, input, secrets) {
      applyDeviceTargetCommon(req, input, secrets);
      req.selfPinRoot = input.selfPinRoot ?? false;
      req.useCachedEnrollment = input.useCachedEnrollment ?? false;
    },
    enrollDevice(req, input, secrets) {
      req.userId = input.userId;
      req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
      if (input.label !== undefined) req.label = input.label;
      if (input.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
      }
    },
    exportPairingSession: applyPairingId,
    finishDevicePairing(req, input) {
      applyCommonTwoFactorFields(req, input);
      req.pairingId = input.pairingId;
      if (input.pairingSessionHandoff !== undefined) {
        req.pairingSessionHandoffJson = JSON.stringify(
          input.pairingSessionHandoff,
        );
      }
    },
    inspectDevicePairing(req, input) {
      req.pairingToken = input.pairingToken;
    },
    listDevices(req, input, secrets) {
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
    },
    listSessions() {},
    login(req, input, secrets) {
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
      applySigningKeypair(
        req,
        input.signingPublicKeyBase64,
        "signingPublicKeyBase64",
        input.signingSecretKeyBase64,
        "signingSecretKeyBase64",
        secrets,
      );
    },
    logout() {},
    pollDevicePairingStatus: applyPairingId,
    recoverWithSeedPhrase(req, input) {
      applyCommonTwoFactorFields(req, input);
      req.removeOtherDevices = input.removeOtherDevices ?? false;
      req.seedPhrase = input.seedPhrase;
      copyOptStringFields(req, input, ["label", "expectedRootFingerprint"]);
      if (input.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
      }
    },
    register(req, input, secrets) {
      req.acceptedLegalTermsVersion = input.acceptedLegalTermsVersion;
      req.rootKeys = encodeRemoteRootKeys(input.rootKeys, secrets);
      req.systemContainers = encodeRemoteSystemContainers(
        input.systemContainers,
      );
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
    },
    removeDevice(req, input, secrets) {
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
    },
    renameDevice(req, input, secrets) {
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
      if (input.newLabel !== undefined) req.label = input.newLabel;
    },
    revokeSession(req, input) {
      req.sessionId = input.sessionId;
    },
    rotateDeviceKeyEpoch: applyDeviceTargetCommon,
    startDevicePairing(req, input) {
      if (input.descriptor !== undefined) {
        req.descriptor = encodeRemoteDeviceDescriptor(input.descriptor);
      }
    },
    twoFactorDisable: applyTwoFactorCodeMethod,
    twoFactorEnable(req, input, secrets) {
      applyRootSigningKeypair(req, input, secrets);
      req.rememberDevice = input.rememberDevice ?? false;
      req.setupChallenge = input.setupChallenge;
      req.twoFactorCode = input.totpCode;
    },
    twoFactorRegenerateRecoveryCodes: applyTwoFactorCodeMethod,
    twoFactorSetup: applyRootSigningKeypair,
    twoFactorStatus() {},
    updateDeviceDescriptor(req, input, secrets) {
      applyDeviceTargetCommon(req, input, secrets);
      req.targetDeviceId = input.targetDeviceId;
      applyDescriptorUpdate(req, input.descriptor);
    },
  },
);
