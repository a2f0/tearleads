import { db } from "@tearleads/api-shared/postgres";
import {
  type AttachmentAccessEventBody,
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerDeleteAccessEventBody,
  type ContainerGrantSubjectType,
  computeAccessEventBodyHash,
  computeAccessManifestHash,
  type DocumentAccessEventBody,
  deriveContainerAccessManifest,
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
import { loadVerifiedPrincipalPolicy } from "../principals/principalPolicy";

export type WireRecord = Record<string, unknown>;

export interface ContainerEventSignInput {
  readonly body: ContainerAccessEventBody;
  readonly dependencyManifestHashes?: readonly string[];
  readonly objectId: string;
  readonly organizationId: string;
  readonly previousManifestHash: string | null;
  readonly signer: TestUser;
}

export type ContainerEventSigner = (
  input: ContainerEventSignInput,
) => Promise<VerifiedAccessEvent>;

export function asVerifiedContainerManifest(
  bundle: AccessManifestBundleWire | VerifiedContainerAccessManifest,
): VerifiedContainerAccessManifest {
  return bundle as unknown as VerifiedContainerAccessManifest;
}

export function toContainerManifestBundleWire(
  manifest: VerifiedContainerAccessManifest,
): AccessManifestBundleWire {
  return {
    event: manifest.event as unknown as WireRecord,
    manifest: manifest.manifest as unknown as WireRecord,
    manifestHash: manifest.manifestHash,
    state: manifest.state as unknown as WireRecord,
  };
}

export function uniqueManifestHashes(
  bundles: readonly AccessManifestBundleWire[],
): string[] {
  return [...new Set(bundles.map((bundle) => bundle.manifestHash))];
}

export async function signAccessEventForTest(input: {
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
  readonly signedAt: string;
  readonly signer: TestUser;
  readonly signerDeviceId?: string;
}) {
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
      signerDeviceId: input.signerDeviceId ?? "test-device",
      signerKeyFingerprint: input.signer.fingerprint,
      signedAt: input.signedAt,
    },
    input.signer.signing.signingPrivateKey,
  );
  return verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: input.signer.signing.signingPublicKey,
  });
}

export async function createManifestBundle(
  state: ContainerAccessManifestState,
  event: VerifiedAccessEvent,
): Promise<AccessManifestBundleWire> {
  const manifest = await deriveContainerAccessManifest(state);

  return {
    event: event as unknown as WireRecord,
    manifest: manifest as unknown as WireRecord,
    manifestHash: await computeAccessManifestHash(manifest),
    state: state as unknown as WireRecord,
  };
}

function principalPolicyKey(policy: VerifiedPrincipalPolicy): string {
  return [
    policy.principalType,
    policy.principalId,
    policy.version,
    policy.stateHash,
  ].join(":");
}

export function uniquePrincipalPolicies(
  policies: readonly VerifiedPrincipalPolicy[],
): VerifiedPrincipalPolicy[] {
  const policiesByKey = new Map<string, VerifiedPrincipalPolicy>();

  for (const policy of policies) {
    policiesByKey.set(principalPolicyKey(policy), policy);
  }

  return [...policiesByKey.values()];
}

export async function loadPrincipalPoliciesForContainerPaths(
  paths: readonly (readonly AccessManifestBundleWire[])[],
): Promise<VerifiedPrincipalPolicy[]> {
  const principalPolicies = await Promise.all(
    paths.flatMap((path) =>
      path.flatMap((bundle) =>
        asVerifiedContainerManifest(bundle).state.referencedPrincipalHeads.map(
          (reference) =>
            loadVerifiedPrincipalPolicy(
              db,
              reference.principalType,
              reference.principalId,
            ),
        ),
      ),
    ),
  );

  return uniquePrincipalPolicies(principalPolicies);
}

export function filterRevokedContainerState(
  previousState: ContainerAccessManifestState,
  previousRecipientTargets: VerifiedContainerKekState["recipientTargets"],
  revokedGrant: {
    readonly subjectId: string;
    readonly subjectType: ContainerGrantSubjectType;
  },
) {
  const remainingUserHeads =
    revokedGrant.subjectType === "user"
      ? previousState.referencedUserDeviceHeads.filter(
          (head) => head.userId !== revokedGrant.subjectId,
        )
      : previousState.referencedUserDeviceHeads;
  return {
    directGrants: previousState.directGrants.filter(
      (grant) =>
        grant.subjectType !== revokedGrant.subjectType ||
        grant.subjectId !== revokedGrant.subjectId,
    ),
    referencedPrincipalHeads: previousState.referencedPrincipalHeads.filter(
      (head) =>
        head.principalType !== revokedGrant.subjectType ||
        head.principalId !== revokedGrant.subjectId,
    ),
    referencedUserDeviceHeads: remainingUserHeads,
    remainingTargets: previousRecipientTargets.filter(
      (target) =>
        target.recipientKind !== revokedGrant.subjectType ||
        target.recipientId !== revokedGrant.subjectId,
    ),
  };
}
