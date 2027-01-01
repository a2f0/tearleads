import {
  type AccessEvent,
  type AccessObjectKind,
  type ContainerCreateAccessEventBody,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  type DocumentLinkAccessEventBody,
  signAccessEvent,
  toFingerprint,
} from "@tearleads/crypto";
import { toWireJson } from "./wire";

export const REGISTER_SIGNED_AT = "2026-04-07T00:00:00.000Z";

/** Who signs a registration's artifacts, and with what key. */
export interface RegistrationSigner {
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}

/** A signer other than the registering user's own root. */
export interface ArtifactSigner {
  readonly signerDeviceId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
}

/** Who signs for the user `input` registers: its artifact signer, or its root. */
export async function registrationSigner(input: {
  artifactSigner?: ArtifactSigner | undefined;
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userId: string;
}): Promise<RegistrationSigner> {
  const { signingPrivateKey, signingPublicKey } = input.artifactSigner ?? input;
  const signerKeyFingerprint = await toFingerprint(signingPublicKey);
  return {
    signerDeviceId:
      input.artifactSigner?.signerDeviceId ??
      createSignerDeviceId(signerKeyFingerprint),
    signerKeyFingerprint,
    signingPrivateKey,
    userId: input.userId,
  };
}

function createSignerDeviceId(signingFingerprint: string): string {
  return `signing-key:${signingFingerprint}`;
}

/** Signs the event that creates `objectId`. */
export async function signRegistrationEvent(input: {
  body: ContainerCreateAccessEventBody | DocumentLinkAccessEventBody;
  dependencyManifestHashes?: readonly string[];
  objectId: string;
  objectKind: AccessObjectKind;
  organizationId: string;
  signer: RegistrationSigner;
}): Promise<{ event: AccessEvent; eventHash: string }> {
  const { body, signer } = input;
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: body.eventType,
      objectKind: input.objectKind,
      objectId: input.objectId,
      organizationId: input.organizationId,
      previousManifestHash: null,
      dependencyManifestHashes: [...(input.dependencyManifestHashes ?? [])],
      bodyHash: await computeAccessEventBodyHash(
        toWireJson(body, `${body.eventType} event body`),
      ),
      signerUserId: signer.userId,
      signerDeviceId: signer.signerDeviceId,
      signerKeyFingerprint: signer.signerKeyFingerprint,
      signedAt: REGISTER_SIGNED_AT,
    },
    signer.signingPrivateKey,
  );

  return {
    event,
    eventHash: await computeAccessEventHash(event),
  };
}
