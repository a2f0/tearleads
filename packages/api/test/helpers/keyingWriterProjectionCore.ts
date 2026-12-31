import { expect } from "bun:test";
import type {
  AttachmentAccessEventBody,
  ContainerAccessEventBody,
  ContainerDeleteAccessEventBody,
  DocumentAccessEventBody,
  VerifiedAccessEvent,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  signAccessEventForTest,
} from "./containers/containerEventWire";

export { asVerifiedContainerManifest };

export interface StoredRootFixture {
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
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
  const verified = await signAccessEventForTest({
    ...input,
    signedAt: "2026-04-27T12:00:00.000Z",
  });

  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}
