import type {
  VerifiedAccessEvent,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import {
  type AccessEventSignInput,
  asVerifiedContainerManifest,
  signAccessEventForTest,
} from "./containers/containerEventWire";

export { asVerifiedContainerManifest };

export interface StoredRootFixture {
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
}

export function createSignedAccessEvent(
  input: AccessEventSignInput,
): Promise<VerifiedAccessEvent> {
  return signAccessEventForTest({
    ...input,
    signedAt: "2026-04-27T12:00:00.000Z",
  });
}
