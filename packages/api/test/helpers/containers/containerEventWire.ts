import { db } from "@tearleads/api-shared/postgres";
import {
  type AttachmentAccessEventBody,
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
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

export interface AccessEventSignInput {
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
}

/** Signs an access event, expecting it to verify. */
export async function signAccessEventForTest(
  input: AccessEventSignInput & {
    readonly signedAt: string;
    readonly signerDeviceId?: string;
  },
): Promise<VerifiedAccessEvent> {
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
  const verified = await verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: input.signer.signing.signingPublicKey,
  });
  if (!verified.ok) {
    throw verified.error;
  }
  return verified.value;
}

export function createSignedContainerEvent(
  input: ContainerEventSignInput,
): Promise<VerifiedAccessEvent> {
  return signAccessEventForTest({
    ...input,
    objectKind: "container",
    signedAt: "2026-04-26T12:00:00.000Z",
  });
}

/** A container's state once the event of `body` has created it. */
export function createdContainerState(
  { eventType: _, ...fields }: ContainerCreateAccessEventBody,
  created: {
    readonly containerId: string;
    readonly eventHash: string;
    readonly organizationId: string;
  },
): ContainerAccessManifestState {
  return {
    ...fields,
    ...created,
    version: 1,
    epoch: 1,
    previousManifestHash: null,
  };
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

interface GrantSubject {
  readonly subjectId: string;
  readonly subjectType: ContainerGrantSubjectType;
}

/** The grant a revocation removes: `revokedGrant`, or else `revokedUser`'s. */
export interface RevokedSubject {
  readonly revokedGrant?: GrantSubject;
  readonly revokedUser?: TestUser;
}

/** The grants and principal heads that stay once `subject` is revoked. */
export function withoutRevokedSubject(
  state: ContainerAccessManifestState,
  { subjectId, subjectType }: GrantSubject,
) {
  return {
    directGrants: state.directGrants.filter(
      (grant) =>
        grant.subjectType !== subjectType || grant.subjectId !== subjectId,
    ),
    referencedPrincipalHeads: state.referencedPrincipalHeads.filter(
      (head) =>
        head.principalType !== subjectType || head.principalId !== subjectId,
    ),
  };
}

/** What the previous head keeps once the grant `input` names is revoked. */
export function filterRevokedContainerState(
  input: RevokedSubject & {
    readonly previous: AccessManifestBundleWire;
    readonly previousKekState: VerifiedContainerKekState;
  },
) {
  const subjectId = input.revokedGrant?.subjectId ?? input.revokedUser?.userId;
  const subjectType = input.revokedGrant?.subjectType ?? "user";
  if (!subjectId) {
    throw new Error("a revoke request requires a revoked grant");
  }
  const { state } = asVerifiedContainerManifest(input.previous);
  return {
    revokedGrant: { subjectId, subjectType },
    remainingState: {
      ...withoutRevokedSubject(state, { subjectId, subjectType }),
      referencedUserDeviceHeads:
        subjectType === "user"
          ? state.referencedUserDeviceHeads.filter(
              (head) => head.userId !== subjectId,
            )
          : state.referencedUserDeviceHeads,
    },
    remainingTargets: input.previousKekState.recipientTargets.filter(
      (target) =>
        target.recipientKind !== subjectType ||
        target.recipientId !== subjectId,
    ),
  };
}
