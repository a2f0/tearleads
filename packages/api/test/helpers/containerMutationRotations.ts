import { db } from "@tearleads/api-shared/postgres";
import {
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerGrantSubjectType,
  computeAccessEventBodyHash,
  computeAccessManifestHash,
  computeContainerKekPredecessorBridgeHash,
  deriveContainerAccessManifest,
  type KeyingCanonicalJson,
  signAccessEvent,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  type VerifiedPrincipalPolicy,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  createTestContainerKekId,
  createTestContainerKekPredecessorBridge,
  createTestRotationKeyring,
} from "./containerKekMaterial";
import {
  createContainerKeyEpoch,
  createContainerKeyWrap,
  parentKekRef,
} from "./containerKeying";
import {
  containerManifestRef,
  containerManifestRefs,
} from "./containerManifestRefs";
import { refreshContainerMutationPrincipal } from "./containerMutationPrincipalRefresh";
import { loadVerifiedPrincipalPolicy } from "./principalPolicy";
import { principalPolicyRefs } from "./principalPolicyRefs";

export function asVerifiedContainerManifest(
  bundle: AccessManifestBundleWire,
): VerifiedContainerAccessManifest {
  return bundle as unknown as VerifiedContainerAccessManifest;
}

export async function createSignedContainerEvent(input: {
  readonly body: ContainerAccessEventBody;
  readonly dependencyManifestHashes?: readonly string[];
  readonly objectId: string;
  readonly organizationId: string;
  readonly previousManifestHash: string | null;
  readonly signer: TestUser;
}): Promise<VerifiedAccessEvent> {
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: input.body.eventType,
      objectKind: "container",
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
      signedAt: "2026-04-26T12:00:00.000Z",
    },
    input.signer.signing.signingPrivateKey,
  );
  const verifiedEvent = await verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: input.signer.signing.signingPublicKey,
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  return verifiedEvent.value;
}

export async function createManifestBundle(
  state: ContainerAccessManifestState,
  event: VerifiedAccessEvent,
): Promise<AccessManifestBundleWire> {
  const manifest = await deriveContainerAccessManifest(state);

  return {
    event: event as unknown as Record<string, unknown>,
    manifest: manifest as unknown as Record<string, unknown>,
    manifestHash: await computeAccessManifestHash(manifest),
    state: state as unknown as Record<string, unknown>,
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
  const policiesByKey = new Map<string, VerifiedPrincipalPolicy>();

  for (const policy of principalPolicies) {
    policiesByKey.set(principalPolicyKey(policy), policy);
  }

  return [...policiesByKey.values()];
}

async function createRotationArtifacts(
  containerId: string,
  previousKekState: VerifiedContainerKekState,
) {
  const containerKeyEpochId = await createTestContainerKekId(
    containerId,
    previousKekState.containerKeyEpoch + 1,
  );
  const predecessorBridge = await createTestContainerKekPredecessorBridge({
    containerId,
    predecessorContainerKeyEpochId: previousKekState.containerKeyEpochId,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const { keyring, keyringHash } = await createTestRotationKeyring({
    containerId,
    retiringKeyEpoch: previousKekState.containerKeyEpoch,
    retiringContainerKeyEpochId: previousKekState.containerKeyEpochId,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  return { containerKeyEpochId, keyring, keyringHash, predecessorBridge };
}

function buildTargetWraps(
  containerKeyEpochId: string,
  parentKekState: VerifiedContainerKekState | null,
  recipientTargets: VerifiedContainerKekState["recipientTargets"],
  wrapManifestHash: string,
) {
  return recipientTargets.map((target) => {
    const parent = target.recipientKind === "container" ? parentKekState : null;
    return createContainerKeyWrap({
      containerKeyEpochId,
      recipientKind: target.recipientKind,
      recipientId: target.recipientId,
      recipientKeyEpochId:
        parent?.containerKeyEpochId ?? target.recipientKeyEpochId,
      recipientKeyFingerprint:
        parent?.keyEpochHash ?? target.recipientKeyFingerprint,
      wrapManifestHash,
    });
  });
}

export async function buildRevokeRequest(input: {
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly revokedGrant?: {
    readonly subjectId: string;
    readonly subjectType: ContainerGrantSubjectType;
  };
  readonly revokedUser?: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const { containerKeyEpochId, keyring, keyringHash, predecessorBridge } =
    await createRotationArtifacts(
      previous.state.containerId,
      input.previousKekState,
    );
  const revokedGrant = input.revokedGrant ?? {
    subjectType: "user" as const,
    subjectId: input.revokedUser?.userId,
  };
  if (!revokedGrant.subjectId) {
    throw new Error("buildRevokeRequest requires a revoked grant");
  }
  const remainingUserHeads =
    revokedGrant.subjectType === "user"
      ? previous.state.referencedUserDeviceHeads.filter(
          (userHead) => userHead.userId !== revokedGrant.subjectId,
        )
      : previous.state.referencedUserDeviceHeads;
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.revoke",
    parentManifestHash:
      input.previousContainerPath.at(-2)?.manifestHash ?? null,
    containerKeyEpochId,
    keyringHash,
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedUserDeviceHeads: remainingUserHeads,
    subjectType: revokedGrant.subjectType,
    subjectId: revokedGrant.subjectId,
  };
  const event = await createSignedContainerEvent({
    body,
    dependencyManifestHashes: [
      ...new Set(input.previousContainerPath.map((m) => m.manifestHash)),
    ],
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...previous.state,
      parentManifestHash: body.parentManifestHash,
      containerKeyPublicKey: body.containerKeyPublicKey,
      epoch: previous.state.epoch + 1,
      previousManifestHash: input.previous.manifestHash,
      eventHash: event.eventHash,
      containerKeyEpochId,
      directGrants: previous.state.directGrants.filter(
        (grant) =>
          grant.subjectType !== revokedGrant.subjectType ||
          grant.subjectId !== revokedGrant.subjectId,
      ),
      referencedPrincipalHeads: previous.state.referencedPrincipalHeads.filter(
        (principalHead) =>
          principalHead.principalType !== revokedGrant.subjectType ||
          principalHead.principalId !== revokedGrant.subjectId,
      ),
      referencedUserDeviceHeads: remainingUserHeads,
    },
    event,
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId,
    keyEpoch: input.previousKekState.containerKeyEpoch + 1,
    manifest: bundle,
    parentKekState: input.parentKekState,
  });
  const remainingTargets = input.previousKekState.recipientTargets.filter(
    (target) =>
      target.recipientKind !== revokedGrant.subjectType ||
      target.recipientId !== revokedGrant.subjectId,
  );
  const { userRecipientKeys } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: principalPolicies,
    currentRecipientTargets: remainingTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
  });
  const wraps = buildTargetWraps(
    containerKeyEpochId,
    input.parentKekState,
    remainingTargets,
    bundle.manifestHash,
  );

  return {
    event: event.event as unknown as Record<string, unknown>,
    body: body as unknown,
    expectedManifestHash: bundle.manifestHash,
    previousManifestRef: containerManifestRef(input.previous),
    previousContainerPathRefs: containerManifestRefs(
      input.previousContainerPath,
    ),
    principalPolicyRefs: principalPolicyRefs(principalPolicies),
    keyEpoch: keyEpoch as unknown as Record<string, unknown>,
    keyring: keyring as unknown as Record<string, unknown>,
    predecessorBridge: predecessorBridge as unknown as Record<string, unknown>,
    wraps: wraps as unknown as Record<string, unknown>[],
    parentKekRef: parentKekRef(input.parentKekState),
    userRecipientKeys: userRecipientKeys as unknown as Record<
      string,
      unknown
    >[],
  };
}

export async function buildRekeyRequest(input: {
  readonly parentKekState: VerifiedContainerKekState;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly replacementPrincipalPolicy?: VerifiedPrincipalPolicy | undefined;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const currentPrincipalPolicies = await loadPrincipalPoliciesForContainerPaths(
    [input.previousContainerPath],
  );
  const {
    principalPolicies,
    recipientTargets,
    referencedPrincipalHeads,
    userRecipientKeys,
  } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies,
    currentRecipientTargets: input.previousKekState.recipientTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
    replacementPrincipalPolicy: input.replacementPrincipalPolicy,
  });
  const { containerKeyEpochId, keyring, keyringHash, predecessorBridge } =
    await createRotationArtifacts(
      previous.state.containerId,
      input.previousKekState,
    );
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.rekey",
    parentManifestHash:
      input.previousContainerPath.at(-2)?.manifestHash ?? null,
    containerKeyEpochId,
    keyringHash,
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedPrincipalHeads,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
  const event = await createSignedContainerEvent({
    body,
    dependencyManifestHashes: [
      ...new Set(
        input.previousContainerPath.map((manifest) => manifest.manifestHash),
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
      parentManifestHash: body.parentManifestHash,
      containerKeyPublicKey: body.containerKeyPublicKey,
      epoch: previous.state.epoch + 1,
      previousManifestHash: input.previous.manifestHash,
      eventHash: event.eventHash,
      containerKeyEpochId,
      referencedPrincipalHeads,
    },
    event,
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId,
    keyEpoch: input.previousKekState.containerKeyEpoch + 1,
    manifest: bundle,
    parentKekState: input.parentKekState,
  });
  const wraps = buildTargetWraps(
    containerKeyEpochId,
    input.parentKekState,
    recipientTargets,
    bundle.manifestHash,
  );
  return {
    event: event.event as unknown as Record<string, unknown>,
    body: body as unknown,
    expectedManifestHash: bundle.manifestHash,
    previousManifestRef: containerManifestRef(input.previous),
    previousContainerPathRefs: containerManifestRefs(
      input.previousContainerPath,
    ),
    principalPolicyRefs: principalPolicyRefs(principalPolicies),
    keyEpoch: keyEpoch as unknown as Record<string, unknown>,
    keyring: keyring as unknown as Record<string, unknown>,
    predecessorBridge: predecessorBridge as unknown as Record<string, unknown>,
    wraps: wraps as unknown as Record<string, unknown>[],
    parentKekRef: parentKekRef(input.parentKekState),
    userRecipientKeys: userRecipientKeys as unknown as Record<
      string,
      unknown
    >[],
  };
}

export async function buildMoveRequest(input: {
  readonly destinationParent: AccessManifestBundleWire;
  readonly destinationParentKekState: VerifiedContainerKekState;
  readonly destinationParentPath: readonly AccessManifestBundleWire[];
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const destinationParent = asVerifiedContainerManifest(
    input.destinationParent,
  );
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
    input.destinationParentPath,
  ]);
  const { containerKeyEpochId, keyring, keyringHash, predecessorBridge } =
    await createRotationArtifacts(
      previous.state.containerId,
      input.previousKekState,
    );
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.move",
    parentContainerId: destinationParent.state.containerId,
    parentManifestHash: input.destinationParent.manifestHash,
    containerKeyEpochId,
    keyringHash,
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
  const paths = [
    ...input.previousContainerPath,
    ...input.destinationParentPath,
  ];
  const event = await createSignedContainerEvent({
    body,
    dependencyManifestHashes: [...new Set(paths.map((m) => m.manifestHash))],
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...previous.state,
      containerKeyPublicKey: body.containerKeyPublicKey,
      epoch: previous.state.epoch + 1,
      previousManifestHash: input.previous.manifestHash,
      eventHash: event.eventHash,
      parentContainerId: destinationParent.state.containerId,
      parentManifestHash: input.destinationParent.manifestHash,
      containerKeyEpochId,
    },
    event,
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId,
    keyEpoch: input.previousKekState.containerKeyEpoch + 1,
    manifest: bundle,
    parentKekState: input.destinationParentKekState,
  });
  const wraps = [
    createContainerKeyWrap({
      containerKeyEpochId,
      recipientKind: "container",
      recipientId: input.destinationParentKekState.containerId,
      recipientKeyEpochId: input.destinationParentKekState.containerKeyEpochId,
      recipientKeyFingerprint: input.destinationParentKekState.keyEpochHash,
      wrapManifestHash: bundle.manifestHash,
    }),
  ];

  return {
    event: event.event as unknown as Record<string, unknown>,
    body: body as unknown,
    expectedManifestHash: bundle.manifestHash,
    previousManifestRef: containerManifestRef(input.previous),
    previousContainerPathRefs: containerManifestRefs(
      input.previousContainerPath,
    ),
    destinationParentContainerPathRefs: containerManifestRefs(
      input.destinationParentPath,
    ),
    principalPolicyRefs: principalPolicyRefs(principalPolicies),
    keyEpoch: keyEpoch as unknown as Record<string, unknown>,
    keyring: keyring as unknown as Record<string, unknown>,
    predecessorBridge: predecessorBridge as unknown as Record<string, unknown>,
    wraps: wraps as unknown as Record<string, unknown>[],
    parentKekRef: parentKekRef(input.destinationParentKekState),
    userRecipientKeys: [],
  };
}
