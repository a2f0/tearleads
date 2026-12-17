import type { MessageInitShape } from "@bufbuild/protobuf";
import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import { encodeRequiredEnum } from "./engineProtoRemoteMappers";
import type {
  EngineRemoteDeviceActorInput,
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteRootKeysInput,
  EngineRemoteTwoFactorInput,
} from "./engineRemoteWorkflowTypes";
import {
  RemoteDeviceActorKind,
  type RemoteDeviceActorSchema,
  type RemoteDeviceDescriptorSchema,
  RemoteDevicePlatform,
  type RemoteProvisionedSystemContainerSchema,
  type RemoteRootKeysSchema,
  type RemoteTwoFactorInputSchema,
  RemoteTwoFactorMethod,
} from "./generated/tearleads/engine/v1/remote_types_pb";

export const TWO_FACTOR_METHOD_MAP: ReadonlyMap<string, RemoteTwoFactorMethod> =
  new Map([
    ["totp", RemoteTwoFactorMethod.TOTP],
    ["recovery_code", RemoteTwoFactorMethod.RECOVERY_CODE],
  ]);

const DEVICE_PLATFORM_MAP: ReadonlyMap<string, RemoteDevicePlatform> = new Map([
  ["android", RemoteDevicePlatform.ANDROID],
  ["cli", RemoteDevicePlatform.CLI],
  ["desktop", RemoteDevicePlatform.DESKTOP],
  ["ios", RemoteDevicePlatform.IOS],
  ["web", RemoteDevicePlatform.WEB],
]);

export function decodeSecretBytes(
  b64: string,
  field: string,
  secrets: Uint8Array[],
): Uint8Array {
  const bytes = decodeCanonicalBase64Bytes(b64, field);
  secrets.push(bytes);
  return bytes;
}

export function decodeSigningKeyPair(
  signingPublicKeyBase64: string,
  signingSecretKeyBase64: string,
  prefix: string,
  secrets: Uint8Array[],
): {
  readonly signingPublicKey: Uint8Array;
  readonly signingSecretKey: Uint8Array;
} {
  const stem =
    prefix === "" || prefix.endsWith(".")
      ? `${prefix}signing`
      : `${prefix}Signing`;
  return {
    signingPublicKey: decodeCanonicalBase64Bytes(
      signingPublicKeyBase64,
      `${stem}PublicKeyBase64`,
    ),
    signingSecretKey: decodeSecretBytes(
      signingSecretKeyBase64,
      `${stem}SecretKeyBase64`,
      secrets,
    ),
  };
}

export function encodeRemoteRootKeys(
  keys: EngineRemoteRootKeysInput,
  secrets: Uint8Array[],
): MessageInitShape<typeof RemoteRootKeysSchema> {
  return {
    recoveryPublicKey: decodeCanonicalBase64Bytes(
      keys.recoveryPublicKeyBase64,
      "recoveryPublicKeyBase64",
    ),
    recoverySecretKey: decodeSecretBytes(
      keys.recoverySecretKeyBase64,
      "recoverySecretKeyBase64",
      secrets,
    ),
    ...decodeSigningKeyPair(
      keys.signingPublicKeyBase64,
      keys.signingSecretKeyBase64,
      "",
      secrets,
    ),
  };
}

export function encodeRemoteDeviceDescriptor(
  descriptor: EngineRemoteDeviceDescriptorInput,
): MessageInitShape<typeof RemoteDeviceDescriptorSchema> {
  return {
    ...(descriptor.os !== undefined ? { os: descriptor.os } : {}),
    platform: encodeRequiredEnum(
      descriptor.platform,
      DEVICE_PLATFORM_MAP,
      "device platform",
    ),
  };
}

export function encodeRemoteDeviceActor(
  actor: EngineRemoteDeviceActorInput,
  secrets: Uint8Array[],
): MessageInitShape<typeof RemoteDeviceActorSchema> {
  switch (actor.kind) {
    case "root":
      return {
        kind: RemoteDeviceActorKind.ROOT,
        rootKeys: encodeRemoteRootKeys(actor, secrets),
      };
    case "device":
      return {
        deviceId: actor.deviceId,
        encapsulationSecretKey: decodeSecretBytes(
          actor.encapsulationSecretKeyBase64,
          "actor.encapsulationSecretKeyBase64",
          secrets,
        ),
        kind: RemoteDeviceActorKind.DEVICE,
        signingSecretKey: decodeSecretBytes(
          actor.signingSecretKeyBase64,
          "actor.signingSecretKeyBase64",
          secrets,
        ),
      };
    case "enrolledDevice":
      return { kind: RemoteDeviceActorKind.ENROLLED_DEVICE };
  }
}

export function encodeRemoteTwoFactorInput(
  tf: EngineRemoteTwoFactorInput,
): MessageInitShape<typeof RemoteTwoFactorInputSchema> {
  return {
    code: tf.code,
    method: encodeRequiredEnum(
      tf.method,
      TWO_FACTOR_METHOD_MAP,
      "twoFactor.method",
    ),
    rememberDevice: tf.rememberDevice ?? false,
    singleUseDeviceToken: tf.singleUseDeviceToken ?? false,
  };
}

export function encodeRemoteSystemContainers(
  containers:
    | ReadonlyArray<{
        readonly slotNamespace: string;
        readonly name: string;
        readonly icon?: string;
      }>
    | undefined,
): Array<MessageInitShape<typeof RemoteProvisionedSystemContainerSchema>> {
  if (!containers) return [];
  return containers.map((c) => ({
    ...(c.icon !== undefined ? { icon: c.icon } : {}),
    name: c.name,
    slotNamespace: c.slotNamespace,
  }));
}
