import type {
  ContainerAccessEventBody,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  deriveUserRecipientKeyEpochId,
  parseUserRecipientKeyEpochId,
  toFingerprint,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { createContainerKeyWrap, parentKekRef } from "./containerKeying";
import {
  containerManifestRef,
  containerManifestRefs,
} from "./containerManifestRefs";
import {
  createManifestBundle,
  createSignedContainerEvent,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerMutationRotations";
import { joinOrg } from "./organizationMembership";
import { principalPolicyRefs } from "./principalPolicyRefs";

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

function userRecipientKeysFromKekTargets(
  kekState: VerifiedContainerKekState,
): ContainerUserRecipientKey[] {
  return kekState.recipientTargets
    .filter((target) => target.recipientKind === "user")
    .map((target) => {
      const parsed = parseUserRecipientKeyEpochId(target.recipientKeyEpochId);
      if (!parsed) {
        throw new Error(
          `Expected user recipientKeyEpochId, got ${target.recipientKeyEpochId}`,
        );
      }
      return {
        userId: target.recipientId,
        userDeviceStateHash: parsed.userDeviceStateHash,
        userKeyEpoch: parsed.userKeyEpoch,
        recipientKeyEpochId: target.recipientKeyEpochId,
        recipientKeyFingerprint: target.recipientKeyFingerprint,
      };
    });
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
  const previous = input.previous as unknown as VerifiedContainerAccessManifest;
  await joinOrg(previous.state.organizationId, input.signer, input.recipient);
  const recipientKey = await userRecipientKey(input.recipient);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const grant = {
    accessLevel: input.accessLevel ?? ("write" as const),
    subjectId: input.recipient.userId,
    subjectType: "user" as const,
  };
  const referencedUserDeviceHead = {
    userId: recipientKey.userId,
    userDeviceStateHash: recipientKey.userDeviceStateHash,
    userKeyEpoch: recipientKey.userKeyEpoch,
    keyFingerprint: recipientKey.recipientKeyFingerprint,
  };
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey: previous.state.containerKeyPublicKey,
    containerKeyEpochId: previous.state.containerKeyEpochId,
    eventType: "container.grant",
    grant,
    referencedPrincipalHead: null,
    referencedUserDeviceHead,
  };
  const event = await createSignedContainerEvent({
    body,
    dependencyManifestHashes: [
      ...new Set(
        input.previousContainerPath.map((bundle) => bundle.manifestHash),
      ),
    ],
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...previous.state,
      directGrants: [...previous.state.directGrants, grant],
      epoch: previous.state.epoch + 1,
      eventHash: event.eventHash,
      previousManifestHash: input.previous.manifestHash,
      referencedUserDeviceHeads: [
        ...previous.state.referencedUserDeviceHeads.filter(
          (head) => head.userId !== referencedUserDeviceHead.userId,
        ),
        referencedUserDeviceHead,
      ],
    },
    event,
  );
  const wraps = [
    ...(input.previousKekState.wraps as readonly ContainerKeyWrap[]),
    createContainerKeyWrap({
      containerKeyEpochId: input.previousKekState.containerKeyEpochId,
      recipientId: recipientKey.userId,
      recipientKeyEpochId: recipientKey.recipientKeyEpochId,
      recipientKeyFingerprint: recipientKey.recipientKeyFingerprint,
      recipientKind: "user",
      wrapManifestHash: bundle.manifestHash,
    }),
  ];

  return {
    body,
    containerManifestHistoryRefs: containerManifestRefs([
      input.previous,
      ...(input.containerManifestHistory ?? []),
    ]),
    event: event.event,
    expectedManifestHash: bundle.manifestHash,
    keyEpoch: input.previousKekState.keyEpoch,
    keyring: null,
    manifest: bundle.manifest,
    parentKekRef: parentKekRef(input.parentKekState),
    predecessorBridge: null,
    previousContainerPathRefs: containerManifestRefs(
      input.previousContainerPath,
    ),
    previousManifestRef: containerManifestRef(input.previous),
    principalPolicyRefs: principalPolicyRefs(principalPolicies),
    userRecipientKeys: [
      ...userRecipientKeysFromKekTargets(input.previousKekState),
      recipientKey,
    ],
    wraps,
  } as unknown as ContainerMutationRequest;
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
