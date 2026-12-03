import {
  type ContainerAccessLevel,
  type ContainerAccessManifestState,
  type ContainerDirectGrant,
  type ContainerGrantAccessEventBody,
  type ContainerKekRecipientTarget,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import type {
  ContainerKekResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { assertContainerAuthorAccess } from "../../../../data/containers/shared/authorAccess";
import { signContainerMutationEvent } from "../../../../data/containers/shared/events";
import {
  asContainerManifestBundle,
  getTargetContainerContext,
  readContainerState,
  uniqueSortedManifestHashes,
  wrapContainerKeyToManagedPrincipal,
  wrapContainerKeyToRootUser,
} from "../../../../data/containers/shared/projection";
import {
  readContainerKeyEpoch,
  readContainerKeyWraps,
} from "../../../../data/containers/shared/readers";
import type {
  ContainerMutationAuthor,
  MaterializedContainerSharePlan,
} from "../../../../data/containers/shared/types";
import { unwrapContainerKekPath } from "../../../../data/documents/shared/projection";
import { projectionVerificationOptions } from "../../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  type PrincipalPolicyCache,
  type ProjectionUserKeyResolver,
  type ReferencedPrincipalPolicyWarmer,
  verifyContainerKekProjectionKeyring,
} from "../../../../data/keyingProjectionVerification";
import type { UnwrapSecretKey } from "../../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import { requireUnwrappedKek } from "../rotation/rotationContext";
import {
  buildContainerSharePlanResult,
  type ContainerShareRecipient,
  collectContainerSharePrincipalPolicies,
  collectShareUserRecipientKeys,
  deriveContainerShareManifest,
  referencedPrincipalHeadFromPolicy,
  replaceContainerWrap,
  shareManifestHistory,
} from "./sharePlanCore";

async function materializeRecipientWrap(input: {
  containerKey: Uint8Array;
  containerKeyEpochId: string;
  manifestHash: string;
  recipient: ContainerShareRecipient;
  state: ContainerAccessManifestState;
  targetKek: ContainerKekResponse;
}): Promise<{
  recipientTarget: ContainerKekRecipientTarget;
  userRecipientKeys: ContainerUserRecipientKey[];
  wrap: ContainerKeyWrap;
}> {
  if (input.recipient.subjectType === "user") {
    const shareRecipient = await wrapContainerKeyToRootUser({
      containerKey: input.containerKey,
      containerKeyEpochId: input.containerKeyEpochId,
      manifestHash: input.manifestHash,
      recipientEncapsulationPublicKey:
        input.recipient.userEncryptionKey.publicKey,
      userDeviceStateHash:
        input.recipient.userEncryptionKey.userDeviceStateHash,
      userId: input.recipient.subjectId,
      userKeyEpoch: input.recipient.userEncryptionKey.userKeyEpoch,
    });
    return {
      recipientTarget: shareRecipient.recipientTarget,
      userRecipientKeys: collectShareUserRecipientKeys({
        newUserRecipientKey: shareRecipient.userRecipientKey,
        state: input.state,
        targetKek: input.targetKek,
      }),
      wrap: shareRecipient.wrap,
    };
  }

  const shareRecipient = await wrapContainerKeyToManagedPrincipal({
    containerKey: input.containerKey,
    containerKeyEpochId: input.containerKeyEpochId,
    manifestHash: input.manifestHash,
    principalEncapsulationPublicKey:
      input.recipient.principalPolicy.state.encapsulationPublicKey,
    principalHead: referencedPrincipalHeadFromPolicy(
      input.recipient.principalPolicy,
    ),
  });
  return {
    recipientTarget: shareRecipient.recipientTarget,
    userRecipientKeys: collectShareUserRecipientKeys({
      state: input.state,
      targetKek: input.targetKek,
    }),
    wrap: shareRecipient.wrap,
  };
}

interface BuildMaterializedContainerSharePlanInput {
  accessLevel: ContainerAccessLevel;
  author: ContainerMutationAuthor;
  eventId?: string | undefined;
  execSql: ExecSql;
  knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  /** False for a projection re-rooted on rotations not yet acknowledged. */
  persistVerificationCheckpoints?: boolean | undefined;
  principalPolicyCache?: PrincipalPolicyCache | undefined;
  previousProjection: ContainerWriterProjectionResponse;
  recipient: ContainerShareRecipient;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  targetSecretKey: UnwrapSecretKey;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

async function buildShareTransition(input: {
  accessLevel: ContainerAccessLevel;
  author: ContainerMutationAuthor;
  eventId?: string | undefined;
  previousProjection: ContainerWriterProjectionResponse;
  recipient: ContainerShareRecipient;
  signedAt?: string | undefined;
  targetManifest: ContainerWriterProjectionResponse["path"][number];
}) {
  const previousState = readContainerState(input.targetManifest);
  if (previousState.organizationId !== input.author.organizationId) {
    throw new Error("Container share author organization mismatch");
  }
  const grant: ContainerDirectGrant = {
    accessLevel: input.accessLevel,
    subjectId: input.recipient.subjectId,
    subjectType: input.recipient.subjectType,
  };
  const referencedPrincipalHead =
    input.recipient.subjectType === "user"
      ? null
      : referencedPrincipalHeadFromPolicy(input.recipient.principalPolicy);
  const referencedUserDeviceHead =
    input.recipient.subjectType === "user"
      ? {
          userId: input.recipient.userEncryptionKey.userId,
          userDeviceStateHash:
            input.recipient.userEncryptionKey.userDeviceStateHash,
          userKeyEpoch: input.recipient.userEncryptionKey.userKeyEpoch,
          keyFingerprint: input.recipient.userEncryptionKey.keyFingerprint,
        }
      : null;
  const body: ContainerGrantAccessEventBody = {
    eventType: "container.grant",
    containerKeyEpochId: previousState.containerKeyEpochId,
    containerKeyPublicKey: previousState.containerKeyPublicKey,
    grant,
    referencedPrincipalHead,
    referencedUserDeviceHead,
  };
  const { event, eventHash } = await signContainerMutationEvent({
    author: input.author,
    body,
    containerId: previousState.containerId,
    dependencyManifestHashes: uniqueSortedManifestHashes(
      input.previousProjection.path,
    ),
    eventId: input.eventId ?? crypto.randomUUID(),
    previousManifestHash: input.targetManifest.manifestHash,
    signedAt: input.signedAt ?? new Date().toISOString(),
  });
  const manifestTransition = await deriveContainerShareManifest({
    eventHash,
    grant,
    previousManifest: input.targetManifest,
    referencedPrincipalHead,
    referencedUserDeviceHead,
  });
  return {
    body,
    event,
    eventHash,
    grant,
    previousState,
    ...manifestTransition,
  };
}

async function collectAuthorizedSharePolicies(
  input: BuildMaterializedContainerSharePlanInput,
) {
  const principalPolicies = await collectContainerSharePrincipalPolicies({
    execSql: input.execSql,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    principalPolicyCache: input.principalPolicyCache,
    previousProjection: input.previousProjection,
    ...(input.recipient.subjectType === "user"
      ? {}
      : { recipientPolicy: input.recipient.principalPolicy }),
    resolveUserKey: input.resolveProjectionUserKey,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  assertContainerAuthorAccess({
    author: input.author,
    projection: input.previousProjection,
    principalPolicies,
    minimumAccess: "admin",
  });
  return principalPolicies;
}

async function verifyShareTargetKeyring(input: {
  readonly target: ReturnType<typeof getTargetContainerContext>;
  readonly verifiedByHash: ReadonlyMap<string, VerifiedContainerAccessManifest>;
}): Promise<void> {
  const verifiedTargetManifest = input.verifiedByHash.get(
    input.target.manifest.manifestHash,
  );
  if (!verifiedTargetManifest) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "Container share target verified manifest is missing",
    );
  }
  await verifyContainerKekProjectionKeyring({
    keyEpoch: readContainerKeyEpoch(
      input.target.kek.keyEpoch,
      "Container share key epoch",
    ),
    keyring: input.target.kek.keyring,
    label: "Container share target KEK",
    verifiedKekManifestHistory: [...input.verifiedByHash.values()].filter(
      (manifest) =>
        manifest.state.containerId === input.target.kek.containerId &&
        manifest.manifestHash !== input.target.manifest.manifestHash,
    ),
    verifiedManifest: verifiedTargetManifest,
  });
}

export async function buildMaterializedContainerSharePlan(
  input: BuildMaterializedContainerSharePlanInput,
): Promise<MaterializedContainerSharePlan> {
  const verifiedByHash = new Map<string, VerifiedContainerAccessManifest>();
  const keksByEpochId = await unwrapContainerKekPath({
    execSql: input.execSql,
    knownContainerKeks: input.knownContainerKeks,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    principalPolicyCache: input.principalPolicyCache,
    projection: input.previousProjection,
    secretKey: input.targetSecretKey,
    verifiedByHash,
    ...projectionVerificationOptions(input),
  });
  const principalPolicies = await collectAuthorizedSharePolicies(input);
  const target = getTargetContainerContext(input.previousProjection);
  await verifyShareTargetKeyring({ target, verifiedByHash });
  const {
    body,
    event,
    eventHash,
    grant,
    manifest,
    manifestHash,
    previousState,
    state,
  } = await buildShareTransition({
    accessLevel: input.accessLevel,
    author: input.author,
    eventId: input.eventId,
    previousProjection: input.previousProjection,
    recipient: input.recipient,
    signedAt: input.signedAt,
    targetManifest: target.manifest,
  });
  const containerKey = requireUnwrappedKek(
    keksByEpochId,
    target.kek,
    "Container share target",
  );
  const { recipientTarget, userRecipientKeys, wrap } =
    await materializeRecipientWrap({
      containerKey,
      containerKeyEpochId: target.kek.containerKeyEpochId,
      manifestHash,
      recipient: input.recipient,
      state,
      targetKek: target.kek,
    });
  const previousWraps = readContainerKeyWraps(
    target.kek.wraps,
    "Container share previous wraps",
  );

  return buildContainerSharePlanResult({
    body,
    containerManifestHistory: shareManifestHistory({
      containerId: previousState.containerId,
      targetKek: target.kek,
      targetManifest: target.manifest,
    }),
    containerKey,
    containerId: previousState.containerId,
    event,
    eventHash,
    grant,
    manifest,
    manifestHash,
    previousManifest: asContainerManifestBundle(target.manifest),
    previousProjection: input.previousProjection,
    principalPolicies,
    recipientTarget,
    state,
    targetKek: target.kek,
    userRecipientKeys,
    wraps: replaceContainerWrap(previousWraps, wrap),
  });
}
