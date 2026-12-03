import type {
  AccessEvent,
  AccessManifest,
  ContainerAccessManifestState,
  ContainerDirectGrant,
  ContainerGrantPrincipalHead,
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerRevokeAccessEventBody,
  ContainerUserRecipientKey,
  ReferencedUserDeviceHead,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import type {
  ContainerKekResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  containerKekParentRef,
  readContainerState,
} from "../../../data/containers/shared/projection";
import type { ContainerRevokePlan } from "../../../data/containers/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import type { PrincipalPolicyCurrentEvidence } from "../../../data/principalContracts/principalPolicyEvidence";
import {
  containerMutationRequestCore,
  previousPathRequestFields,
} from "./mutationRequestCore";

export type ContainerRevokeSubject = Pick<
  ContainerDirectGrant,
  "subjectId" | "subjectType"
>;

function isSameContainerGrantSubject(
  left: Pick<ContainerDirectGrant, "subjectId" | "subjectType">,
  right: Pick<ContainerDirectGrant, "subjectId" | "subjectType">,
): boolean {
  return (
    left.subjectType === right.subjectType && left.subjectId === right.subjectId
  );
}

function isSameReferencedPrincipalSubject(
  head: ContainerGrantPrincipalHead,
  revokedSubject: ContainerRevokeSubject,
): boolean {
  return (
    head.principalType === revokedSubject.subjectType &&
    head.principalId === revokedSubject.subjectId
  );
}

function removeContainerGrant(
  grants: readonly ContainerDirectGrant[],
  revokedSubject: ContainerRevokeSubject,
): ContainerDirectGrant[] {
  return grants.filter(
    (grant) => !isSameContainerGrantSubject(grant, revokedSubject),
  );
}

function removeReferencedPrincipalHead(
  principalHeads: ContainerGrantPrincipalHead[],
  revokedSubject: ContainerRevokeSubject,
): ContainerGrantPrincipalHead[] {
  if (revokedSubject.subjectType === "user") {
    return principalHeads;
  }

  return principalHeads.filter(
    (head) => !isSameReferencedPrincipalSubject(head, revokedSubject),
  );
}

function requireRevokedGrantExists(input: {
  previousState: ContainerAccessManifestState;
  revokedSubject: ContainerRevokeSubject;
}): void {
  if (
    !input.previousState.directGrants.some((grant) =>
      isSameContainerGrantSubject(grant, input.revokedSubject),
    )
  ) {
    throw new Error("Container grant is not present");
  }
}

export async function deriveContainerRevokeManifest(input: {
  containerKeyEpochId: string;
  parentManifestHash: string | null;
  containerKeyPublicKey: string | null;
  eventHash: string;
  previousManifest: ContainerWriterProjectionResponse["path"][number];
  referencedUserDeviceHeads: ReferencedUserDeviceHead[];
  revokedSubject: ContainerRevokeSubject;
}): Promise<Pick<ContainerRevokePlan, "manifest" | "manifestHash" | "state">> {
  const previousState = readContainerState(input.previousManifest);
  requireRevokedGrantExists({
    previousState,
    revokedSubject: input.revokedSubject,
  });

  const state: ContainerAccessManifestState = {
    ...previousState,
    parentManifestHash: input.parentManifestHash,
    containerKeyPublicKey: input.containerKeyPublicKey,
    epoch: previousState.epoch + 1,
    previousManifestHash: input.previousManifest.manifestHash,
    eventHash: input.eventHash,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants: removeContainerGrant(
      previousState.directGrants,
      input.revokedSubject,
    ),
    referencedPrincipalHeads: removeReferencedPrincipalHead(
      previousState.referencedPrincipalHeads,
      input.revokedSubject,
    ),
    referencedUserDeviceHeads: input.referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);

  return {
    manifest,
    manifestHash: await computeAccessManifestHash(manifest),
    state,
  };
}

export function buildContainerRevokeRequest(input: {
  body: ContainerRevokeAccessEventBody;
  event: AccessEvent;
  keyEpoch: ContainerKeyEpoch;
  keyring: ContainerKekKeyring;
  manifest: AccessManifest;
  manifestHash: string;
  parentKek: ContainerKekResponse | null;
  predecessorBridge: ContainerKekPredecessorBridge;
  previousManifest: AccessManifestBundleWire;
  previousProjection: ContainerWriterProjectionResponse;
  principalPolicies: readonly PrincipalPolicyCurrentEvidence[];
  userRecipientKeys: readonly ContainerUserRecipientKey[];
  wraps: readonly ContainerKeyWrap[];
}): ContainerMutationRequest {
  return {
    ...containerMutationRequestCore("revoke", input),
    ...previousPathRequestFields(
      input.previousManifest,
      input.previousProjection,
    ),
    predecessorBridge: readCanonicalRecord(
      input.predecessorBridge,
      "Container revoke predecessor bridge",
    ),
    keyring: readCanonicalRecord(input.keyring, "Container revoke keyring"),
    parentKekRef: input.parentKek
      ? containerKekParentRef(input.parentKek)
      : null,
  };
}
