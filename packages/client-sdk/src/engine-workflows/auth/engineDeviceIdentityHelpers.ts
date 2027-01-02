import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { RootPublicIdentity } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  isPlainRecord,
  readRecordField,
  readTextField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import { applyAuthenticatedEngineSession } from "./engineAuthSessionHelpers";
import {
  closeEngineRootIdentityIfOpen,
  resolveRootSigningFingerprint,
  runWithOptionalEngineRootIdentity,
} from "./engineOpenIdentity";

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
  return { os: readTextField(value, "os"), platform };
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

type RootKeyIdentityView = Pick<
  Tearleads["identity"],
  "encapsulationKeyPair" | "signingFingerprint" | "signingKeyPair"
>;

/**
 * What this install can offer to sign a change to the user's devices with. The
 * engine decides: the device that is enrolled here signs, and the root key only
 * where none ever was. When root keys are held, names the open root identity
 * (`openIdentity`) by fingerprint instead of sending root secret keys.
 */
export async function offerDeviceActor(
  identity: RootKeyIdentityView,
): Promise<EngineRemoteDeviceActorInput> {
  const rootSigningKeyFingerprint =
    await resolveRootSigningFingerprint(identity);
  return rootSigningKeyFingerprint
    ? { kind: "root", rootSigningKeyFingerprint }
    : { kind: "enrolledDevice" };
}

/** Who changes the user's devices, and the root keys that the change names. */
interface DeviceChangeCredentials {
  readonly actor: EngineRemoteDeviceActorInput;
  readonly rootRecoveryPublicKeyBase64: string;
  readonly rootSigningPublicKeyBase64: string;
  readonly userId: string;
}

/** Runs the workflow that `buildInput` makes of the credentials. */
type RunDeviceChange = (
  buildInput: (
    credentials: DeviceChangeCredentials,
  ) => EngineRemoteAuthWorkflowInput,
) => Promise<Readonly<Record<string, unknown>>>;

/**
 * Binds a change to the user's devices to the identity that is signed in now.
 * The root keys are opened for that identity alone. Null if nobody is signed in.
 */
export function bindDeviceChange(
  client: EngineClient,
  tearleads: Tearleads,
): RunDeviceChange | null {
  const userId = tearleads.session.userId;
  const identitySnapshot = tearleads.identity.snapshot;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !rootPub) return null;
  return async (buildInput) => {
    const actor = await offerDeviceActor(identitySnapshot);
    return runWithOptionalEngineRootIdentity(
      client,
      identitySnapshot,
      actor.kind === "root",
      () => tearleads.identity.snapshot === identitySnapshot,
      (hooks) =>
        runEngineRemoteAuthWorkflow(
          client,
          buildInput({ actor, ...rootPub, userId }),
          hooks,
        ),
    );
  };
}

export function extractApprovedRootIdentity(
  data: Readonly<Record<string, unknown>>,
  signingFingerprint: string,
): RootPublicIdentity | null {
  const signingPublicKeyBase64 = readTextField(
    data,
    "rootSigningPublicKeyBase64",
  );
  const encapsulationPublicKeyBase64 = readTextField(
    data,
    "rootEncapsulationPublicKeyBase64",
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
 * Applies the authenticated device-backed session and best-effort closes any
 * root identity held by the active engine (even if session application returns
 * false or a second tab opened the root identity).
 */
export async function applySessionAndDropWorkerRootKeys(
  client: EngineClient,
  tearleads: Tearleads,
  data: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  try {
    return applyAuthenticatedEngineSession(tearleads, data);
  } finally {
    await closeEngineRootIdentityIfOpen(
      client,
      (error) => {
        tearleads.logError("Failed to close open engine root identity", error);
      },
      { force: true },
    );
  }
}
