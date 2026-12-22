import type { EngineRemoteDeviceActorInput } from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { RootPublicIdentity } from "../../client";
import type { Tearleads } from "../../Tearleads";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";
import { buildRootKeysFromIdentity } from "./engineAuthSessionHelpers";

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

/**
 * What this install can offer to sign a change to the user's devices with. The
 * engine decides: the device that is enrolled here signs, and the root key only
 * where none ever was.
 */
export function offerDeviceActor(
  identity: Tearleads["identity"],
): EngineRemoteDeviceActorInput {
  const rootKeys = buildRootKeysFromIdentity(identity);
  return rootKeys ? { kind: "root", ...rootKeys } : { kind: "enrolledDevice" };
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
