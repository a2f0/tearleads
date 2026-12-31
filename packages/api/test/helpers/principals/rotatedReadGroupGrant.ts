import { db } from "@tearleads/api-shared/postgres";
import type {
  ContainerGrantPrincipalHead,
  PrincipalContainerGrant,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import {
  derivePrincipalRecipientKeyEpochId,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import {
  isCommitOrganizationGroupPolicyResponse,
  isCreateOrganizationGroupResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { routeApp } from "../../../src/routeApp";
import {
  asVerifiedContainerManifest,
  uniquePrincipalPolicies,
} from "../containers/containerEventWire";
import { userRecipientKeysFromKekTargets } from "../containers/containerKeying";
import { assembleContainerGrantRequest } from "../containers/containerMutationWire";
import { buildRootContainerRekeyMutation } from "../containers/containerRekey";
import {
  accessManifestFromContainerResponse,
  createSignedAccessEvent,
  kekStateFromContainerResponse,
} from "../keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "../keyingWriterProjectionRevoke";
import { createGroupRequest } from "../organizations/organizationGroup";
import { joinOrg } from "../organizations/organizationMembership";
import type { DecryptableStoredRootFixture } from "../registeredRootKek";
import { groupPolicyPayload } from "./groupPolicyPayload";
import {
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "./principalPolicy";
import {
  deriveVerifiedSuccessorPolicy,
  signPrincipalPolicyBundle,
} from "./principalPolicyFixture";

type PolicyCommitTransport = (
  path: string,
  init: RequestInit,
) => Response | Promise<Response>;

export interface SignedGroupSuccessor {
  readonly policy: VerifiedPrincipalPolicy;
  readonly request: PutPrincipalPolicyRequest;
}

export async function signGroupSuccessor(input: {
  actor: TestUser;
  current: VerifiedPrincipalPolicy;
  grants: readonly PrincipalContainerGrant[];
  projection?: VerifiedPrincipalPolicy["projection"];
}): Promise<SignedGroupSuccessor> {
  const projection = input.projection ?? input.current.projection;
  const signed = await signPrincipalPolicyBundle({
    actor: input.actor,
    grants: input.grants,
    keyEpoch: input.current.keyEpoch + 1,
    payloadCiphertext: await groupPolicyPayload(
      input.current.principalId,
      projection,
    ),
    prevStateHash: input.current.stateHash,
    principalId: input.current.principalId,
    projection,
    signedAt: new Date(
      Date.parse(input.current.state.signedAt) + 1_000,
    ).toISOString(),
    version: input.current.version + 1,
  });
  const policy = await deriveVerifiedSuccessorPolicy({
    currentPolicy: input.current,
    signedState: signed,
  });

  return {
    policy,
    request: {
      state: signed.state,
      encryptedPayload: signed.encryptedPayload,
      projection: signed.projection,
      grants: signed.grants,
      memberEnvelopes: signed.memberEnvelopes,
    },
  };
}

function principalHead(
  policy: VerifiedPrincipalPolicy,
): ContainerGrantPrincipalHead {
  return {
    principalType: "group",
    principalId: policy.principalId,
    version: policy.version,
    keyEpoch: policy.keyEpoch,
    stateHash: policy.stateHash,
    keyFingerprint: policy.state.keyFingerprint,
  };
}

export async function createManagedPrincipalWrap(input: {
  readonly containerKey: Uint8Array;
  readonly containerKeyEpochId: string;
  readonly policy: VerifiedPrincipalPolicy;
  readonly wrapManifestHash: string;
}) {
  const [wrapped] = await wrapDekForRecipients(input.containerKey, [
    base64ToBytes(input.policy.state.encapsulationPublicKey),
  ]);
  invariant(wrapped, "expected a managed-principal container wrap");
  const head = principalHead(input.policy);

  return {
    containerKeyEpochId: input.containerKeyEpochId,
    recipientKind: "group" as const,
    recipientId: head.principalId,
    recipientKeyEpochId: derivePrincipalRecipientKeyEpochId(head),
    recipientKeyFingerprint: wrapped.keyFingerprint,
    kemCipherText: bytesToBase64(wrapped.kemCipherText),
    wrappedKey: bytesToBase64(wrapped.wrappedKey),
    wrapManifestHash: input.wrapManifestHash,
  };
}

export async function buildManagedGroupGrantMutation(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly actor: TestUser;
  readonly container: {
    readonly bundle: AccessManifestBundleWire;
    readonly kekState: VerifiedContainerKekState;
    readonly plaintextKek: Uint8Array;
  };
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly policy: VerifiedPrincipalPolicy;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.container.bundle);
  const reference = principalHead(input.policy);
  const grant = {
    accessLevel: input.accessLevel,
    subjectId: reference.principalId,
    subjectType: "group" as const,
  };

  const { request } = await assembleContainerGrantRequest({
    buildWraps: async (wrapManifestHash) => [
      ...input.container.kekState.wraps,
      await createManagedPrincipalWrap({
        containerKey: input.container.plaintextKek,
        containerKeyEpochId: input.container.kekState.containerKeyEpochId,
        policy: input.policy,
        wrapManifestHash,
      }),
    ],
    directGrants: [...previous.state.directGrants, grant],
    grant,
    parentKekState: input.parentKekState,
    previous: input.container.bundle,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.container.kekState,
    principalPolicies: uniquePrincipalPolicies([
      ...input.principalPolicies,
      input.policy,
    ]),
    referencedPrincipalHead: reference,
    referencedPrincipalHeads: [
      ...previous.state.referencedPrincipalHeads,
      reference,
    ],
    referencedUserDeviceHead: null,
    signEvent: (eventInput) =>
      createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
    signer: input.actor,
    userRecipientKeys: userRecipientKeysFromKekTargets(
      input.container.kekState,
    ),
  });
  return request;
}

export async function createGrantedOrganizationReadGroup(input: {
  readonly accessLevel: "admin" | "read" | "write";
  readonly actor: TestUser;
  readonly additionalMembers: readonly TestUser[];
  readonly containerId: string;
  readonly name: string;
  readonly organizationId: string;
  readonly requireCreateResponseShape?: boolean;
}): Promise<{
  readonly granted: SignedGroupSuccessor;
  readonly groupId: string;
}> {
  const groupId = crypto.randomUUID();
  const createResponse = await routeApp.request(
    `/organizations/${input.organizationId}/groups`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.actor.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await createGroupRequest({
          actor: input.actor,
          additionalMembers: input.additionalMembers,
          groupId,
          name: input.name,
        }),
      ),
    },
  );
  invariant(createResponse.ok, await createResponse.clone().text());
  if (input.requireCreateResponseShape) {
    const created: unknown = await createResponse.json();
    invariant(
      isCreateOrganizationGroupResponse(created),
      "expected a created read group",
    );
  }
  const initialPolicy = await loadVerifiedPrincipalPolicy(db, "group", groupId);
  const granted = await signGroupSuccessor({
    actor: input.actor,
    current: initialPolicy,
    grants: [
      {
        accessLevel: input.accessLevel,
        containerId: input.containerId,
      },
    ],
  });
  return { granted, groupId };
}

export async function submitSuccessor(input: {
  actor: TestUser;
  containerMutation: ContainerMutationRequest;
  groupId: string;
  organizationId: string;
  successor: SignedGroupSuccessor;
  request?: PolicyCommitTransport;
}) {
  const response = await submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    groupId: input.groupId,
    ...(input.request ? { request: input.request } : {}),
    groupPolicy: {
      ...input.successor.request,
      containerMutations: [input.containerMutation],
    },
    organizationId: input.organizationId,
  });
  invariant(response.ok, await response.clone().text());
  const body: unknown = await response.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(body),
    "expected a compound group policy response",
  );
  const mutation = body.groupPolicy.containerMutations[0];
  invariant(mutation, "expected a dependent container mutation");
  return mutation;
}

async function rotateRootGroupPolicy(input: {
  readonly actor: TestUser;
  readonly groupId: string;
  readonly organizationId: string;
  readonly root: DecryptableStoredRootFixture;
  readonly successor: SignedGroupSuccessor;
  readonly request?: PolicyCommitTransport;
}): Promise<DecryptableStoredRootFixture> {
  const rekey = await buildRootContainerRekeyMutation({
    previous: input.root,
    replacementPrincipalPolicy: input.successor.policy,
    signer: input.actor,
  });
  rekey.request.wraps = (await Promise.all(
    rekey.kekState.recipientTargets.map(async (target) => {
      invariant(
        target.recipientKind === "group",
        "expected root rekey recipients to be groups",
      );
      const policy = rekey.container.principalPolicies?.find(
        (candidate) =>
          candidate.principalType === target.recipientKind &&
          candidate.principalId === target.recipientId,
      );
      invariant(policy, "expected root rekey recipient policy");
      return createManagedPrincipalWrap({
        containerKey: rekey.plaintextKek,
        containerKeyEpochId: rekey.kekState.containerKeyEpochId,
        policy,
        wrapManifestHash: rekey.bundle.manifestHash,
      });
    }),
  )) as unknown as Record<string, unknown>[];
  const mutation = await submitSuccessor({
    actor: input.actor,
    containerMutation: rekey.request,
    ...(input.request ? { request: input.request } : {}),
    groupId: input.groupId,
    organizationId: input.organizationId,
    successor: input.successor,
  });
  return {
    bundle: await accessManifestFromContainerResponse(mutation),
    keyringEntries: rekey.keyringEntries,
    kekState: await kekStateFromContainerResponse(mutation),
    plaintextKek: rekey.plaintextKek,
    principalPolicies: rekey.container.principalPolicies ?? [],
  };
}

export async function grantRootThroughRotatedReadGroup(input: {
  accessLevel?: "admin" | "read" | "write";
  actor: TestUser;
  reader: TestUser;
  root: DecryptableStoredRootFixture;
}): Promise<{
  readonly groupId: string;
  readonly root: DecryptableStoredRootFixture;
}> {
  const organizationId = asVerifiedContainerManifest(input.root.bundle).state
    .organizationId;
  await joinOrg(organizationId, input.actor, input.reader);
  const accessLevel = input.accessLevel ?? "read";
  const { granted, groupId } = await createGrantedOrganizationReadGroup({
    accessLevel,
    actor: input.actor,
    additionalMembers: [input.reader],
    containerId: input.root.kekState.containerId,
    name: "Cold readers",
    organizationId,
    requireCreateResponseShape: true,
  });
  const grantMutation = await submitSuccessor({
    actor: input.actor,
    containerMutation: await buildManagedGroupGrantMutation({
      accessLevel,
      actor: input.actor,
      container: input.root,
      parentKekState: null,
      policy: granted.policy,
      previousContainerPath: [input.root.bundle],
      principalPolicies: input.root.principalPolicies,
    }),
    groupId,
    organizationId,
    successor: granted,
  });
  const grantedRoot: DecryptableStoredRootFixture = {
    bundle: await accessManifestFromContainerResponse(grantMutation),
    kekState: await kekStateFromContainerResponse(grantMutation),
    plaintextKek: input.root.plaintextKek,
    principalPolicies: uniquePrincipalPolicies([
      ...input.root.principalPolicies,
      granted.policy,
    ]),
  };

  const rotated = await signGroupSuccessor({
    actor: input.actor,
    current: granted.policy,
    grants: granted.policy.grants,
  });
  const rotatedRoot = await rotateRootGroupPolicy({
    actor: input.actor,
    groupId,
    organizationId,
    root: grantedRoot,
    successor: rotated,
  });
  return { groupId, root: rotatedRoot };
}

export async function rotateRootGroupMembership(input: {
  readonly actor: TestUser;
  readonly groupId: string;
  readonly removedMemberUserId: string;
  readonly root: DecryptableStoredRootFixture;
  readonly request?: PolicyCommitTransport;
}): Promise<DecryptableStoredRootFixture> {
  const current = await loadVerifiedPrincipalPolicy(db, "group", input.groupId);
  const successor = await signGroupSuccessor({
    actor: input.actor,
    current,
    grants: current.grants,
    projection: current.projection.filter(
      (member) => member.userId !== input.removedMemberUserId,
    ),
  });
  return rotateRootGroupPolicy({
    actor: input.actor,
    groupId: input.groupId,
    organizationId: asVerifiedContainerManifest(input.root.bundle).state
      .organizationId,
    root: input.root,
    successor,
    ...(input.request ? { request: input.request } : {}),
  });
}

export async function revokeRootRotatedReadGroup(input: {
  readonly actor: TestUser;
  readonly groupId: string;
  readonly removedMemberUserId?: string;
  readonly root: DecryptableStoredRootFixture;
}): Promise<void> {
  const current = await loadVerifiedPrincipalPolicy(db, "group", input.groupId);
  const successor = await signGroupSuccessor({
    actor: input.actor,
    current,
    grants: [],
    projection: input.removedMemberUserId
      ? current.projection.filter(
          (member) => member.userId !== input.removedMemberUserId,
        )
      : current.projection,
  });
  const revoke = await buildRootRevokeRequest({
    previous: input.root.bundle,
    previousKekState: input.root.kekState,
    revokedGrant: {
      subjectId: input.groupId,
      subjectType: "group",
    },
    signer: input.actor,
  });
  revoke.principalPolicyRefs = revoke.principalPolicyRefs.filter(
    (ref) => ref.principalId !== input.groupId,
  );
  await submitSuccessor({
    actor: input.actor,
    containerMutation: revoke,
    groupId: input.groupId,
    organizationId: asVerifiedContainerManifest(input.root.bundle).state
      .organizationId,
    successor,
  });
}
