import { expect } from "bun:test";
import {
  type AttachmentAccessEventBody,
  type ContainerAccessEventBody,
  type ContainerDeleteAccessEventBody,
  computeAccessEventBodyHash,
  type DocumentAccessEventBody,
  type KeyingCanonicalJson,
  signAccessEvent,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  type VerifiedPrincipalPolicy,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";

export interface StoredRootFixture {
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
}

export function asVerifiedContainerManifest(
  bundle: AccessManifestBundleWire,
): VerifiedContainerAccessManifest {
  return bundle as unknown as VerifiedContainerAccessManifest;
}

export async function createSignedAccessEvent(input: {
  readonly body:
    | AttachmentAccessEventBody
    | ContainerAccessEventBody
    | ContainerDeleteAccessEventBody
    | DocumentAccessEventBody;
  readonly dependencyManifestHashes?: readonly string[];
  readonly eventId?: string;
  readonly objectId: string;
  readonly objectKind: "blob" | "container" | "document";
  readonly organizationId: string;
  readonly previousManifestHash: string | null;
  readonly signer: TestUser;
}): Promise<VerifiedAccessEvent> {
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: input.eventId ?? crypto.randomUUID(),
      eventType: input.body.eventType,
      objectKind: input.objectKind,
      objectId: input.objectId,
      organizationId: input.organizationId,
      previousManifestHash: input.previousManifestHash,
      dependencyManifestHashes: [...(input.dependencyManifestHashes ?? [])],
      bodyHash: await computeAccessEventBodyHash(
        input.body as unknown as KeyingCanonicalJson,
      ),
      signerUserId: input.signer.userId,
      signerDeviceId: "test-device",
      signerKeyFingerprint: input.signer.fingerprint,
      signedAt: "2026-04-27T12:00:00.000Z",
    },
    input.signer.signing.signingPrivateKey,
  );
  const verified = await verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: input.signer.signing.signingPublicKey,
  });

  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}
