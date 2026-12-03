import type {
  AccessEvent,
  AccessManifest,
  ContainerAccessManifestState,
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerRevokeAccessEventBody,
  ContainerUserRecipientKey,
} from "@tearleads/crypto";
import {
  computeContainerKekKeyringHash,
  computeContainerKekPredecessorBridgeHash,
  deriveContainerKekWrappingPublicKey,
  KeyingVerificationError,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import type {
  ContainerKekResponse,
  ContainerRotationResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { assertContainerAuthorAccess } from "../../../data/containers/shared/authorAccess";
import {
  buildContainerCreateKeyEpoch,
  signContainerMutationEvent,
} from "../../../data/containers/shared/events";
import { isStaleParentContainerPathFailure } from "../../../data/containers/shared/mutationFailures";
import {
  asContainerManifestBundle,
  containerKekParentRef,
  uniqueSortedManifestHashes,
} from "../../../data/containers/shared/projection";
import type {
  ContainerMutationAuthor,
  ContainerRevokeApi,
  ContainerRevokePlan,
  ContainerRotationResult,
  MaterializedContainerRevokePlan,
} from "../../../data/containers/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import {
  type PrincipalPolicyCache,
  type ProjectionUserKeyResolver,
  type ReferencedPrincipalPolicyWarmer,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import type { PrincipalPolicyCurrentEvidence } from "../../../data/principalContracts/principalPolicyEvidence";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  type ContainerRotationBag,
  type ContainerRotationCollaborators,
  containerRotationBag,
} from "../containerMutationCollaborators";
import { buildContainerRotationArtifacts } from "./move/moveRotation";
import {
  containerMutationRequestCore,
  previousPathRequestFields,
} from "./mutationRequestCore";
import {
  submitAcknowledgedContainerMutation,
  submitContainerRotation,
} from "./mutationSubmit";
import { containerWriterProjectionFromRotationPlan } from "./rekey/rekeyProjection";
import {
  type ContainerRevokeSubject,
  deriveContainerRevokeManifest,
} from "./revokeManifest";
import { resolveRotationContext } from "./rotation/rotationContext";
import { collectContainerRevokePrincipalPolicies } from "./rotation/rotationPrincipalPolicies";
import { buildContainerRotationWraps } from "./rotation/rotationWraps";
import { refreshedPrincipalPolicies } from "./share/sharePlanCore";

function buildContainerRevokeRequest(input: {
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

function buildContainerRevokePlanResult(input: {
  body: ContainerRevokeAccessEventBody;
  containerId: string;
  containerKey: Uint8Array;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyring: ContainerKekKeyring;
  manifest: AccessManifest;
  manifestHash: string;
  parentKek: ContainerKekResponse | null;
  predecessorBridge: ContainerKekPredecessorBridge;
  previousManifest: AccessManifestBundleWire;
  previousProjection: ContainerWriterProjectionResponse;
  principalPolicies: readonly PrincipalPolicyCurrentEvidence[];
  state: ContainerAccessManifestState;
  userRecipientKeys: ContainerUserRecipientKey[];
  wraps: ContainerKeyWrap[];
}): MaterializedContainerRevokePlan {
  const plan: ContainerRevokePlan = {
    body: input.body,
    containerId: input.containerId,
    containerKeyEpochId: input.containerKeyEpochId,
    event: input.event,
    eventHash: input.eventHash,
    keyEpoch: input.keyEpoch,
    keyring: input.keyring,
    manifest: input.manifest,
    manifestHash: input.manifestHash,
    previousManifest: input.previousManifest,
    request: buildContainerRevokeRequest({
      body: input.body,
      event: input.event,
      keyEpoch: input.keyEpoch,
      keyring: input.keyring,
      manifest: input.manifest,
      manifestHash: input.manifestHash,
      parentKek: input.parentKek,
      predecessorBridge: input.predecessorBridge,
      previousManifest: input.previousManifest,
      previousProjection: input.previousProjection,
      principalPolicies: input.principalPolicies,
      userRecipientKeys: input.userRecipientKeys,
      wraps: input.wraps,
    }),
    state: input.state,
    userRecipientKeys: input.userRecipientKeys,
    wraps: input.wraps,
  };

  return { containerKey: input.containerKey, plan };
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: Revoke planning has to keep the manifest, KEK, wraps, and signed event in one auditable transition.
export async function buildMaterializedContainerRevokePlan(input: {
  author: ContainerMutationAuthor;
  eventId?: string | undefined;
  execSql: ExecSql;
  /** Keys a batch minted above this container and has yet to commit. */
  knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  /** False for a projection re-rooted on rotations not yet acknowledged. */
  persistVerificationCheckpoints?: boolean | undefined;
  previousProjection: ContainerWriterProjectionResponse;
  /** Verified policies the path may cite before they are stored locally. */
  principalPolicyCache?: PrincipalPolicyCache | undefined;
  replacementPrincipalPolicy?: PrincipalPolicyCurrentEvidence | undefined;
  revokedSubject: ContainerRevokeSubject;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  targetSecretKey: UnwrapSecretKey;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}): Promise<MaterializedContainerRevokePlan> {
  const resolveProjectionUserKey = requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Remote container revoke",
  );
  const {
    parentKek,
    parentPublicKey,
    predecessorContainerKey,
    previousState,
    target,
  } = await resolveRotationContext(input, "revoke");
  const principalPolicies = await collectContainerRevokePrincipalPolicies({
    execSql: input.execSql,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    previousProjection: input.previousProjection,
    principalPolicyCache: input.principalPolicyCache,
    resolveUserKey: resolveProjectionUserKey,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  assertContainerAuthorAccess({
    author: input.author,
    projection: input.previousProjection,
    principalPolicies,
    minimumAccess: "admin",
  });
  const nextContainerKeyEpoch = target.kek.containerKeyEpoch + 1;
  const { containerKey, containerKeyEpochId, keyring, predecessorBridge } =
    await buildContainerRotationArtifacts({
      containerId: previousState.containerId,
      currentKek: target.kek,
      currentKeyMaterial: predecessorContainerKey,
      keyEpoch: nextContainerKeyEpoch,
      signedEpochIds: target.signedEpochIds,
    });
  const body: ContainerRevokeAccessEventBody = {
    eventType: "container.revoke",
    parentManifestHash:
      input.previousProjection.path.at(-2)?.manifestHash ?? null,
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: previousState.containerId,
      keyMaterial: containerKey,
    }),
    containerKeyEpochId,
    keyringHash: await computeContainerKekKeyringHash(keyring),
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    subjectId: input.revokedSubject.subjectId,
    subjectType: input.revokedSubject.subjectType,
  };
  const { event, eventHash } = await signContainerMutationEvent({
    author: input.author,
    body,
    containerId: previousState.containerId,
    dependencyManifestHashes: uniqueSortedManifestHashes(
      input.previousProjection.path,
    ),
    eventId: input.eventId ?? crypto.randomUUID(),
    previousManifestHash: target.manifest.manifestHash,
    signedAt: input.signedAt ?? new Date().toISOString(),
  });
  const { manifest, manifestHash, state } = await deriveContainerRevokeManifest(
    {
      containerKeyPublicKey: body.containerKeyPublicKey,
      parentManifestHash: body.parentManifestHash,
      containerKeyEpochId,
      eventHash,
      previousManifest: target.manifest,
      revokedSubject: input.revokedSubject,
    },
  );
  const keyEpoch = buildContainerCreateKeyEpoch({
    containerId: previousState.containerId,
    containerKeyEpochId,
    eventHash,
    keyEpoch: nextContainerKeyEpoch,
    manifestHash,
    parentContainerKeyEpochId: parentKek?.containerKeyEpochId ?? null,
  });

  const replacementPrincipalPolicy = input.replacementPrincipalPolicy;
  if (
    replacementPrincipalPolicy &&
    (replacementPrincipalPolicy.principalType !==
      input.revokedSubject.subjectType ||
      replacementPrincipalPolicy.principalId !== input.revokedSubject.subjectId)
  ) {
    throw new Error("Container revoke replacement principal does not match");
  }
  // The revoked group's successor replaces its retiring head rather than
  // dropping it: an ancestor rekeyed in the same batch cites that successor,
  // and when the group's ancestor grant is the signer's only admin path, the
  // server can authorize this revoke only through it. The new state grants
  // the group nothing here, so it still receives no wrap.
  const currentPrincipalPolicies = refreshedPrincipalPolicies({
    previousPolicies: principalPolicies,
    replacementPrincipalPolicy,
  });
  const { userRecipientKeys, wraps } = await buildContainerRotationWraps({
    containerKey,
    containerKeyEpochId,
    manifestHash,
    operationLabel: "Container revoke",
    parentKek,
    parentPublicKey,
    principalPolicies: currentPrincipalPolicies,
    resolveUserKey: resolveProjectionUserKey,
    state,
  });

  return buildContainerRevokePlanResult({
    body,
    containerId: previousState.containerId,
    containerKey,
    containerKeyEpochId,
    event,
    eventHash,
    keyEpoch,
    keyring,
    manifest,
    manifestHash,
    parentKek,
    predecessorBridge,
    previousManifest: asContainerManifestBundle(target.manifest),
    previousProjection: input.previousProjection,
    principalPolicies: currentPrincipalPolicies,
    state,
    userRecipientKeys,
    wraps,
  });
}

export interface RevokeRemoteContainerRequest {
  author: ContainerMutationAuthor;
  containerId: string;
  eventId?: string | undefined;
  revokedSubject: ContainerRevokeSubject;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

type RevokeRemoteContainerInput = RevokeRemoteContainerRequest &
  ContainerRotationBag<ContainerRevokeApi>;

export type RevokedRemoteContainer = {
  containerKey: Uint8Array;
  plan: ContainerRevokePlan;
  response: ContainerRotationResponse;
};

const STALE_PATH = Symbol("stale-revoke-path");

async function submitRevocation(
  input: RevokeRemoteContainerInput,
  plan: ContainerRevokePlan,
  carried: readonly ContainerMutationRequest[],
): Promise<ContainerRotationResult> {
  const request = carried.length
    ? { ...plan.request, containerRekeys: [...carried] }
    : plan.request;
  const options = {
    expectedPaymentRequiredOrganizationId: input.author.organizationId,
    stillCurrent: input.stillCurrent,
  };
  const { revokeContainerResult } = input.apiClient;
  return submitContainerRotation({
    plain: () =>
      input.apiClient.revokeContainer(input.containerId, request, options),
    result: revokeContainerResult
      ? () =>
          revokeContainerResult.call(
            input.apiClient,
            input.containerId,
            request,
            { ...options, reportErrors: false },
          )
      : undefined,
  });
}

async function planRevoke(input: RevokeRemoteContainerInput) {
  const previousProjection = await input.apiClient.getContainerWriterProjection(
    input.containerId,
    { stillCurrent: input.stillCurrent },
  );
  if (!previousProjection) {
    return null;
  }

  const materializedPlan = await buildMaterializedContainerRevokePlan({
    author: input.author,
    eventId: input.eventId,
    execSql: input.execSql,
    previousProjection,
    revokedSubject: input.revokedSubject,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    signedAt: input.signedAt,
    stillCurrent: input.stillCurrent,
    targetSecretKey: input.targetSecretKey,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  return { previousProjection, materializedPlan };
}

async function revokeRemoteContainerOnce(
  input: RevokeRemoteContainerInput,
  retriesStalePath: boolean,
  onAccepted: () => void,
): Promise<RevokedRemoteContainer | typeof STALE_PATH | null> {
  const planned = await planRevoke(input);
  if (!planned) return null;
  const { previousProjection, materializedPlan } = planned;
  let stalePath = false;
  const revoked = await submitAcknowledgedContainerMutation({
    onAccepted,
    reportSecurityIncident: input.reportSecurityIncident,
    recitationPolicies: [],
    apiClient: input.apiClient,
    author: input.author,
    carriedRekeys: {
      planning: {
        apiClient: input.apiClient,
        author: input.author,
        execSql: input.execSql,
        knownContainerKeks: new Map([
          [
            materializedPlan.plan.containerKeyEpochId,
            materializedPlan.containerKey,
          ],
        ]),
        resolveProjectionUserKey: input.resolveProjectionUserKey,
        stillCurrent: input.stillCurrent,
        targetSecretKey: input.targetSecretKey,
        warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      },
      rotated: () =>
        containerWriterProjectionFromRotationPlan({
          plan: materializedPlan.plan,
          previousProjection,
        }),
    },
    containerKey: materializedPlan.containerKey,
    execSql: input.execSql,
    plan: materializedPlan.plan,
    stillCurrent: input.stillCurrent,
    submit: async (carried) => {
      const result = await submitRevocation(
        input,
        materializedPlan.plan,
        carried,
      );
      if (
        !result.ok &&
        retriesStalePath &&
        isStaleParentContainerPathFailure(result)
      ) {
        stalePath = true;
        // The refused transaction rolled back. Replan it without reporting an
        // error that the caller can repair; a second refusal is terminal.
        return { ok: false, status: result.status, code: result.code };
      }
      return result;
    },
  });
  return revoked ?? (stalePath ? STALE_PATH : null);
}

async function revokeRemoteContainerAttempt(
  input: RevokeRemoteContainerInput,
  retriesStalePath: boolean,
): Promise<RevokedRemoteContainer | typeof STALE_PATH | null> {
  let accepted = false;
  try {
    return await revokeRemoteContainerOnce(input, retriesStalePath, () => {
      accepted = true;
    });
  } catch (error) {
    // Our own or a carried descendant's cached projection may trail a pin,
    // or its history a checkpoint pinned meanwhile (a retryable missing
    // dependency). Refresh only a refused/unsubmitted attempt, never an
    // accepted rotation.
    if (
      retriesStalePath &&
      !accepted &&
      ((error instanceof KeyingVerificationError &&
        error.code === "rollback") ||
        error instanceof ProjectionDependencyUnavailableError)
    )
      return STALE_PATH;
    throw error;
  }
}

/** A concurrent mutation can advance the path while a revoke is in flight. */
export async function revokeRemoteContainer(
  collaborators: ContainerRotationCollaborators<ContainerRevokeApi>,
  request: RevokeRemoteContainerRequest,
): Promise<RevokedRemoteContainer | null> {
  const input = { ...request, ...containerRotationBag(collaborators) };
  if (input.stillCurrent?.() === false) return null;
  const first = await revokeRemoteContainerAttempt(input, true);
  if (first !== STALE_PATH) return first;
  if (input.stillCurrent?.() === false) return null;
  input.apiClient.evictContainerWriterProjection?.(input.containerId);
  input.apiClient.evictWriterProjectionsCiting?.([input.containerId]);
  const second = await revokeRemoteContainerAttempt(input, false);
  return second === STALE_PATH ? null : second;
}
