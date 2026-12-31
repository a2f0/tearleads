import type {
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  deriveUserRecipientKeyEpochId,
  toFingerprint,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { joinOrg } from "../organizations/organizationMembership";
import {
  asVerifiedContainerManifest,
  type ContainerEventSigner,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerEventWire";
import {
  createContainerKeyWrap,
  userRecipientKeysFromKekTargets,
} from "./containerKeying";
import { createSignedContainerEvent } from "./containerMutationRotations";
import { assembleContainerGrantRequest } from "./containerMutationWire";

export async function userRecipientKey(
  user: TestUser,
): Promise<ContainerUserRecipientKey> {
  const recipientKeyFingerprint = await toFingerprint(
    user.userEncryptionKem.publicKey,
  );
  const userDeviceStateHash = user.userDeviceStateHash;
  const userKeyEpoch = user.userKeyEpoch;
  return {
    userId: user.userId,
    userDeviceStateHash,
    userKeyEpoch,
    recipientKeyEpochId: deriveUserRecipientKeyEpochId({
      userId: user.userId,
      userDeviceStateHash,
      userKeyEpoch,
    }),
    recipientKeyFingerprint,
  };
}

export async function buildUserContainerGrantRequest(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly recipient: TestUser;
  readonly signEvent: ContainerEventSigner;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  await joinOrg(previous.state.organizationId, input.signer, input.recipient);
  const recipientKey = await userRecipientKey(input.recipient);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const grant = {
    accessLevel: input.accessLevel,
    subjectId: input.recipient.userId,
    subjectType: "user" as const,
  };
  const referencedUserDeviceHead = {
    userId: recipientKey.userId,
    userDeviceStateHash: recipientKey.userDeviceStateHash,
    userKeyEpoch: recipientKey.userKeyEpoch,
    keyFingerprint: recipientKey.recipientKeyFingerprint,
  };
  const { bundle, request } = await assembleContainerGrantRequest({
    buildWraps: (wrapManifestHash) => [
      ...(input.previousKekState.wraps as readonly ContainerKeyWrap[]),
      createContainerKeyWrap({
        containerKeyEpochId: input.previousKekState.containerKeyEpochId,
        recipientId: recipientKey.userId,
        recipientKeyEpochId: recipientKey.recipientKeyEpochId,
        recipientKeyFingerprint: recipientKey.recipientKeyFingerprint,
        recipientKind: "user",
        wrapManifestHash,
      }),
    ],
    ...(input.containerManifestHistory
      ? { containerManifestHistory: input.containerManifestHistory }
      : {}),
    directGrants: [...previous.state.directGrants, grant],
    grant,
    parentKekState: input.parentKekState,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies,
    referencedPrincipalHead: null,
    referencedUserDeviceHead,
    referencedUserDeviceHeads: [
      ...previous.state.referencedUserDeviceHeads.filter(
        (head) => head.userId !== referencedUserDeviceHead.userId,
      ),
      referencedUserDeviceHead,
    ],
    signEvent: input.signEvent,
    signer: input.signer,
    userRecipientKeys: [
      ...userRecipientKeysFromKekTargets(input.previousKekState),
      recipientKey,
    ],
  });

  return {
    ...request,
    manifest: bundle.manifest,
  } as unknown as ContainerMutationRequest;
}

export async function buildContainerGrantRequest(input: {
  readonly accessLevel?: "admin" | "read" | "write" | undefined;
  // Further manifests of this container the KEK binding needs, such as the
  // key epoch's creation manifest once the head has advanced past it; a
  // client takes these from its writer projection history.
  readonly containerManifestHistory?:
    | readonly AccessManifestBundleWire[]
    | undefined;
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly recipient: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  return buildUserContainerGrantRequest({
    accessLevel: input.accessLevel ?? "write",
    containerManifestHistory: [
      input.previous,
      ...(input.containerManifestHistory ?? []),
    ],
    parentKekState: input.parentKekState,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    recipient: input.recipient,
    signEvent: createSignedContainerEvent,
    signer: input.signer,
  });
}

export function buildRootGrantRequest(input: {
  readonly accessLevel?: "admin" | "read" | "write" | undefined;
  readonly previous: AccessManifestBundleWire;
  readonly previousKekState: VerifiedContainerKekState;
  readonly recipient: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  return buildContainerGrantRequest({
    ...input,
    parentKekState: null,
    previousContainerPath: [input.previous],
  });
}
