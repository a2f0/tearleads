import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
  type VerifiedContainerKekState,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { commitUserDeviceState } from "../api";
import { registeredDeviceChain } from "../auth/userDeviceChain";
import type { StoredRootFixture } from "../keyingWriterProjectionKit";
import { joinOrg } from "../organizations/organizationMembership";
import {
  putGroupPrincipalPolicy,
  shareWithNewGroup,
} from "../principals/groupPolicyContainerCommits";
import { asVerifiedContainerManifest } from "./containerEventWire";
import { buildContainerGrantRequest } from "./containerGrantMutation";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "./containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  type ContainerHead,
  createChild,
  expectMutationSuccess,
  headRequestBase,
  kekStateFromResponse,
  postMutation,
} from "./containerMutationRoutes";
import { expectLaneBaselineContains } from "./laneFixtures";
import type { StoredContainerMutation } from "./storedContainerMutation";

async function submitHeadMutation(
  containerId: string,
  operation: "move" | "rekey" | "revoke" | "share",
  request: ContainerMutationRequest,
  token: string,
) {
  const response = await postMutation({
    path: `/containers/${containerId}/${operation}`,
    request,
    token,
  });
  return { request, response };
}

/** Creates a child container beneath a committed container head. */
export function createChildUnder(input: {
  readonly ancestors: readonly AccessManifestBundleWire[];
  readonly containerId?: string;
  readonly metadataDocumentId?: string;
  readonly parent: StoredContainerMutation;
  readonly signer: TestUser;
}): Promise<StoredContainerMutation> {
  const { ancestors, parent, ...rest } = input;
  const parentBundle = accessManifestFromResponse(parent);
  return createChild({
    ...rest,
    parent: parentBundle,
    parentContainerPath: [...ancestors, parentBundle],
    parentKekState: kekStateFromResponse(parent),
  });
}

export async function postContainerRekey(
  input: ContainerHead & {
    readonly replacementPrincipalPolicy?: VerifiedPrincipalPolicy;
    readonly signer: TestUser;
  },
) {
  const { ancestors, head, parentKekState, ...rekeyOptions } = input;
  const request = await buildRekeyRequest({
    ...headRequestBase({ ancestors, head, parentKekState }),
    ...rekeyOptions,
  });
  return submitHeadMutation(
    head.containerId,
    "rekey",
    request,
    input.signer.token,
  );
}

export interface MoveContainerInput {
  readonly destinationAncestors: readonly AccessManifestBundleWire[];
  readonly destinationParent: StoredContainerMutation;
  readonly head: StoredContainerMutation;
  readonly previousAncestors: readonly AccessManifestBundleWire[];
  readonly signer: TestUser;
}

export async function postContainerMove(input: MoveContainerInput) {
  const destinationBundle = accessManifestFromResponse(input.destinationParent);
  const previousBundle = accessManifestFromResponse(input.head);
  const request = await buildMoveRequest({
    destinationParent: destinationBundle,
    destinationParentKekState: kekStateFromResponse(input.destinationParent),
    destinationParentPath: [...input.destinationAncestors, destinationBundle],
    previous: previousBundle,
    previousContainerPath: [...input.previousAncestors, previousBundle],
    previousKekState: kekStateFromResponse(input.head),
    signer: input.signer,
  });
  return submitHeadMutation(
    input.head.containerId,
    "move",
    request,
    input.signer.token,
  );
}

export async function moveContainer(
  input: MoveContainerInput,
): Promise<StoredContainerMutation> {
  const { response } = await postContainerMove(input);
  return expectMutationSuccess(response);
}

export async function postContainerRevoke(
  input: ContainerHead & {
    readonly revokedGrant?: {
      readonly subjectId: string;
      readonly subjectType: "group" | "user";
    };
    readonly revokedUser?: TestUser;
    readonly signer: TestUser;
  },
) {
  const { ancestors, head, parentKekState, ...revokeOptions } = input;
  const request = await buildRevokeRequest({
    ...headRequestBase({ ancestors, head, parentKekState }),
    ...revokeOptions,
  });
  return submitHeadMutation(
    head.containerId,
    "revoke",
    request,
    input.signer.token,
  );
}

export async function postContainerUserGrant(
  input: ContainerHead & {
    readonly accessLevel?: "admin" | "read" | "write";
    readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
    readonly recipient: TestUser;
    readonly signer: TestUser;
  },
): Promise<Response> {
  const { ancestors, head, parentKekState, ...grantOptions } = input;
  const request = await buildContainerGrantRequest({
    ...headRequestBase({ ancestors, head, parentKekState }),
    ...grantOptions,
  });
  const { response } = await submitHeadMutation(
    head.containerId,
    "share",
    request,
    input.signer.token,
  );
  return response;
}

/** Arranges a root child shared with a new group containing `recipient`, plus the recipient's lane baseline. */
export async function arrangeGroupSharedChild() {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  await joinOrg(created.organizationId, owner, recipient);
  const { grantedGroup, groupPrincipalId, shared } = await shareWithNewGroup({
    ancestors: [root.bundle],
    head: created,
    members: [{ userId: recipient.userId }],
    parentKekState: root.kekState,
    signer: owner,
  });
  const recipientBaseline = await expectLaneBaselineContains({
    containerId: created.containerId,
    token: recipient.token,
  });
  return {
    created,
    grantedGroup,
    groupPrincipalId,
    owner,
    recipient,
    recipientBaseline,
    root,
    shared,
  };
}

/** Rotates a group policy and rekeys a single container head against it. */
export async function rotateGroupPolicyWithContainerRekey(input: {
  readonly actor: TestUser;
  readonly ancestors: readonly AccessManifestBundleWire[];
  readonly grantedGroup: {
    readonly policy: { readonly keyEpoch: number; readonly version: number };
    readonly stateHash: string;
  };
  readonly groupPrincipalId: string;
  readonly head: StoredContainerMutation;
  readonly members: readonly { readonly userId: string }[];
  readonly parentKekState: VerifiedContainerKekState;
  readonly signedAt: string;
}) {
  return putGroupPrincipalPolicy({
    actor: input.actor,
    keyEpoch: input.grantedGroup.policy.keyEpoch + 1,
    members: input.members,
    prevStateHash: input.grantedGroup.stateHash,
    principalId: input.groupPrincipalId,
    principalKem: generateKemSeedAndKeyPair(),
    prepareContainerMutations: async ({ policy }) => [
      await buildRekeyRequest({
        ...headRequestBase(input),
        replacementPrincipalPolicy: policy,
        signer: input.actor,
      }),
    ],
    signedAt: input.signedAt,
    version: input.grantedGroup.policy.version + 1,
  });
}

/** Extracts the built-in admin group grant, reference, and policy from a root. */
export function findRootAdminGrant(root: StoredRootFixture) {
  const rootManifest = asVerifiedContainerManifest(root.bundle);
  const adminGrant = rootManifest.state.directGrants.find(
    (grant) => grant.subjectType === "group" && grant.accessLevel === "admin",
  );
  if (!adminGrant) {
    throw new Error("Expected root admin group grant");
  }
  const adminReference = rootManifest.state.referencedPrincipalHeads.find(
    (reference) =>
      reference.principalType === adminGrant.subjectType &&
      reference.principalId === adminGrant.subjectId,
  );
  if (!adminReference) {
    throw new Error("Expected root admin group reference");
  }
  const adminPolicy = root.principalPolicies?.find(
    (policy) =>
      policy.principalType === adminGrant.subjectType &&
      policy.principalId === adminGrant.subjectId,
  );
  if (!adminPolicy) {
    throw new Error("Expected root admin group policy");
  }
  return { adminGrant, adminPolicy, adminReference, rootManifest };
}

/**
 * Rotates a registered user's `user_device_states` chain from epoch 1 to
 * epoch 2 via `PUT /auth/device-state` by replacing their initial device,
 * returning the new epoch credentials without mutating `user`.
 */
export async function rotateUserKeyEpoch(user: TestUser) {
  const chain = await registeredDeviceChain(user);
  if (!chain.progress) {
    throw new Error("Expected verified registered user device chain");
  }
  const replacementDevice = generateUserDeviceKeys();
  const nextSecret = createUserKeyEpochSecret();
  const nextEncryptionKem = deriveUserEncryptionKeyPair(nextSecret);
  const authored = await authorUserDeviceState({
    identity: chain.identity,
    progress: chain.progress,
    addDevices: [
      {
        deviceId: replacementDevice.deviceId,
        signingPublicKey: replacementDevice.signingKeyPair.signingPublicKey,
        encapsulationPublicKey:
          replacementDevice.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
      },
    ],
    removeDeviceIds: [user.device.deviceId],
    keyEpochSecrets: [user.userKeyEpochSecret, nextSecret],
    signer: {
      kind: "root",
      signingPrivateKey: user.signing.signingPrivateKey,
    },
    signedAt: new Date("2026-04-08T00:00:00.000Z").toISOString(),
  });
  const commitRes = await commitUserDeviceState(authored.bundle, user.token);
  expect(commitRes.status, await commitRes.clone().text()).toBe(200);
  const stateHash = authored.progress.stateHashes[1];
  if (!stateHash) {
    throw new Error("Expected v2 user device state hash");
  }

  return {
    device: replacementDevice,
    userDeviceStateHash: stateHash,
    userEncryptionKem: nextEncryptionKem,
    userKeyEpoch: authored.bundle.link.state.keyEpoch,
    userKeyEpochSecret: nextSecret,
  };
}
