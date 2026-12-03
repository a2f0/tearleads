import type { PrincipalPolicyAuthorization } from "@tearleads/crypto";
import {
  type ContainerUserRecipientKey,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  KeyingVerificationError,
  resolveContainerUserRecipientKey,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  verifyContainerKekState,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { PrincipalPolicyCurrentEvidence } from "../../principalContracts/principalPolicyEvidence";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import type { ExecSql } from "../../sqlite/sqlSchema";
import { addBundleByHash } from "../checkpoints/bundleVerification";
import {
  createProjectionCheckpointContext,
  finalizeProjectionCheckpoints,
  observeAccessManifestCheckpoints,
  observeVerifiedKekLevels,
  observeVerifiedProjectionBundles,
  type ProjectionCheckpointContext,
} from "../checkpoints/checkpointContext";
import { verifyWithHeldBundleRecovery } from "../checkpoints/heldBundleRecovery";
import { preloadLocalAccessManifestCheckpoints } from "../checkpoints/manifestCheckpointVerification";
import { throwKeyingVerificationShapeFailure } from "../error";
import { collectReferencedPrincipalPolicies } from "../principalPolicy/principalPolicyVerification";
import { verifyProjectionAuthorizationEvidence } from "../principalPolicy/projectionAuthorizationEvidence";
import {
  readContainerKekRecipientTarget,
  readContainerKeyEpoch,
  readContainerKeyWrap,
} from "../readers";
import type {
  OpenPrincipalPolicyBundleReader,
  PrincipalPolicyCache,
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../types";
import {
  assertProjectionVerificationCurrent,
  generationGuardedPrincipalPolicyWarmer,
  withGenerationGuardedPolicyWarmer,
} from "../types";
import { isContainerKekProjectionKeyringVerified } from "./containerKekKeyringVerification";
import { verifyContainerManifestBundle } from "./containerManifestVerification";
import { verifyContainerManifestPath } from "./containerPathVerification";

async function collectContainerUserRecipientKeys(input: {
  readonly containerManifest: VerifiedContainerAccessManifest;
  readonly resolveUserKey: ProjectionUserKeyResolver;
}): Promise<ContainerUserRecipientKey[]> {
  const userRecipientKeys: ContainerUserRecipientKey[] = [];

  for (const reference of input.containerManifest.state
    .referencedUserDeviceHeads) {
    const userKey = await input.resolveUserKey(reference.userId);
    if (!userKey) {
      throw new ProjectionDependencyUnavailableError(
        `Container writer projection recipient key could not be resolved for ${reference.userId}`,
      );
    }
    const resolveChain = input.resolveUserKey.userDeviceChain;
    if (!resolveChain) {
      throw new ProjectionDependencyUnavailableError(
        `User device chain resolver is unavailable for ${reference.userId}`,
      );
    }
    const progress = await resolveChain(userKey, {
      stateHash: reference.userDeviceStateHash,
    });
    if (!progress) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Container writer projection recipient device chain is missing for ${reference.userId}`,
      );
    }
    const resolved = resolveContainerUserRecipientKey(progress, reference);
    if (!resolved) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Container writer projection recipient user device reference does not match verified chain for ${reference.userId}`,
      );
    }
    userRecipientKeys.push(resolved);
  }

  return userRecipientKeys;
}

function containerKekManifestHistory(input: {
  readonly history: readonly VerifiedContainerAccessManifest[];
  readonly verifiedManifest: VerifiedContainerAccessManifest;
}): VerifiedContainerAccessManifest[] {
  const historyByHash = new Map<string, VerifiedContainerAccessManifest>();

  for (const manifest of input.history) {
    if (
      manifest.state.containerId === input.verifiedManifest.state.containerId &&
      manifest.manifestHash !== input.verifiedManifest.manifestHash
    ) {
      historyByHash.set(manifest.manifestHash, manifest);
    }
  }

  return [...historyByHash.values()];
}

async function verifyContainerKekProjection(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly kek: ContainerWriterProjectionResponse["containerKeks"][number];
  readonly label: string;
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly verifiedManifest: VerifiedContainerAccessManifest;
  readonly verifiedManifestHistory: readonly VerifiedContainerAccessManifest[];
  readonly parentManifestHistory: readonly VerifiedContainerAccessManifest[];
}): Promise<VerifiedContainerKekState> {
  if (input.verifiedManifest.state.parentContainerId && !input.parentKekState) {
    throw new Error(`${input.label} requires verified parent KEK state`);
  }

  const keyEpoch = readContainerKeyEpoch(
    input.kek.keyEpoch,
    `${input.label} key epoch`,
  );
  const wraps = input.kek.wraps.map((wrap, index) =>
    readContainerKeyWrap(wrap, `${input.label} wrap[${index}]`),
  );
  const userRecipientKeys = await collectContainerUserRecipientKeys({
    containerManifest: input.verifiedManifest,
    resolveUserKey: input.resolveUserKey,
  });
  const verifiedKekManifestHistory = containerKekManifestHistory({
    history: input.verifiedManifestHistory,
    verifiedManifest: input.verifiedManifest,
  });
  const verified = await verifyContainerKekState({
    allowHistoricalParentEpoch: true,
    containerManifest: input.verifiedManifest,
    containerManifestHistory: verifiedKekManifestHistory,
    parentManifestHistory: input.parentManifestHistory,
    keyEpoch,
    parentKekState: input.parentKekState,
    principalPolicies: input.authorizationEvidence,
    userRecipientKeys,
    wraps,
  });
  if (!verified.ok) {
    throw new Error(`${input.label} KEK verification failed`);
  }

  const keyEpochHash = await computeContainerKeyEpochHash(keyEpoch);
  if (keyEpochHash !== input.kek.keyEpochHash) {
    throw new Error(`${input.label} key epoch hash mismatch`);
  }
  const recipientTargets = input.kek.recipientTargets.map((target, index) =>
    readContainerKekRecipientTarget(
      target,
      `${input.label} recipient target[${index}]`,
    ),
  );
  const keyTargetHash =
    await computeContainerKekRecipientTargetHash(recipientTargets);
  if (
    keyTargetHash !== input.kek.keyTargetHash ||
    keyTargetHash !== verified.value.keyTargetHash
  ) {
    throw new Error(`${input.label} target hash mismatch`);
  }
  if (
    verified.value.containerKeyEpochId !== input.kek.containerKeyEpochId ||
    verified.value.containerKeyEpoch !== input.kek.containerKeyEpoch ||
    verified.value.accessManifestHash !== input.kek.accessManifestHash ||
    verified.value.parentContainerKeyEpochId !==
      input.kek.parentContainerKeyEpochId
  ) {
    throw new Error(`${input.label} identity mismatch`);
  }
  if (
    !(await isContainerKekProjectionKeyringVerified({
      keyEpoch,
      keyring: input.kek.keyring,
      label: input.label,
      verifiedKekManifestHistory,
      verifiedManifest: input.verifiedManifest,
    }))
  ) {
    input.checkpointContext.unverifiedKekLevels.add(input.kek);
  }

  return verified.value;
}

interface ContainerWriterProjectionVerificationInput {
  readonly execSql: ExecSql;
  readonly openPrincipalPolicyBundleReader: OpenPrincipalPolicyBundleReader;
  readonly persistVerificationCheckpoints?: boolean | undefined;
  readonly principalPolicyCache?: PrincipalPolicyCache | undefined;
  readonly projection: ContainerWriterProjectionResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly verifiedByHash?:
    | Map<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly warmReferencedPrincipalPolicies?:
    | ReferencedPrincipalPolicyWarmer
    | undefined;
}

export function verifiedContainerManifestsForBundles(
  bundlesByHash: ReadonlyMap<string, AccessManifestBundleWireResponse>,
  verifiedByHash: ReadonlyMap<string, VerifiedContainerAccessManifest>,
): VerifiedContainerAccessManifest[] {
  return [...bundlesByHash.keys()].flatMap((manifestHash) => {
    const verified = verifiedByHash.get(manifestHash);
    return verified ? [verified] : [];
  });
}

function collectContainerProjectionBundles(
  projection: ContainerWriterProjectionResponse,
): Map<string, AccessManifestBundleWireResponse> {
  const bundlesByHash = new Map<string, AccessManifestBundleWireResponse>();
  addContainerWriterProjectionBundles(
    bundlesByHash,
    projection,
    "Container writer projection",
  );
  return bundlesByHash;
}

async function collectAndPreloadContainerProjectionBundles(
  projection: ContainerWriterProjectionResponse,
  checkpointContext: ProjectionCheckpointContext,
): Promise<Map<string, AccessManifestBundleWireResponse>> {
  if (projection.path.length !== projection.containerKeks.length) {
    throw new Error(
      "Container writer projection path and KEKs are inconsistent",
    );
  }
  const bundlesByHash = collectContainerProjectionBundles(projection);
  await preloadLocalAccessManifestCheckpoints({
    bundles: projection.path,
    execSql: checkpointContext.execSql,
    localCheckpoints: checkpointContext.localCheckpoints,
  });
  return bundlesByHash;
}

export async function verifyContainerWriterProjectionWithContext(
  input: Omit<
    ContainerWriterProjectionVerificationInput,
    "execSql" | "openPrincipalPolicyBundleReader"
  > & {
    readonly authorizationEvidence?: readonly PrincipalPolicyAuthorization[];
  },
  checkpointContext: ProjectionCheckpointContext,
): Promise<VerifiedContainerAccessManifest[]> {
  const bundlesByHash = await collectAndPreloadContainerProjectionBundles(
    input.projection,
    checkpointContext,
  );

  const verifiedByHash =
    input.verifiedByHash ?? new Map<string, VerifiedContainerAccessManifest>();
  const principalPolicyCache: PrincipalPolicyCache =
    input.principalPolicyCache ?? new Map();
  const verification = {
    checkpointContext,
    principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  };
  const authorizationEvidence =
    input.authorizationEvidence ??
    (await verifyProjectionAuthorizationEvidence({
      ...verification,
      bundles: [...bundlesByHash.values()],
      policyEvidence: input.projection.policyEvidence,
      organizationId: input.projection.organizationId,
      stillCurrent: input.stillCurrent,
    }));
  const verifiedPath = await verifyContainerManifestPath({
    ...verification,
    authorizationEvidence,
    requireAuthorizationEvidence: true,
    servedAsCurrent: true,
    bundlesByHash,
    enforceLocalCheckpoints: true,
    label: "Container writer projection path",
    path: input.projection.path,
    verifiedByHash,
  });

  const verifiedKekStates: VerifiedContainerKekState[] = [];
  for (const [index, kek] of input.projection.containerKeks.entries()) {
    const verifiedManifest = verifiedPath[index];
    if (!verifiedManifest) {
      throw new Error(`Container writer projection KEK[${index}] is missing`);
    }
    const verifiedManifestHistory: VerifiedContainerAccessManifest[] = [];
    for (const [
      historyIndex,
      bundle,
    ] of kek.containerManifestHistory.entries()) {
      verifiedManifestHistory.push(
        await verifyContainerManifestBundle({
          ...verification,
          authorizationEvidence,
          requireAuthorizationEvidence: true,
          bundle,
          bundlesByHash,
          enforceLocalCheckpoint: false,
          label: `Container writer projection KEK[${index}] history[${historyIndex}]`,
          parentPath: verifiedPath.slice(0, index),
          verifiedByHash,
        }),
      );
    }

    const verifiedKekState = await verifyContainerKekProjection({
      authorizationEvidence,
      checkpointContext,
      kek,
      label: `Container writer projection KEK[${index}]`,
      parentKekState: index > 0 ? (verifiedKekStates[index - 1] ?? null) : null,
      resolveUserKey: input.resolveUserKey,
      verifiedManifest,
      verifiedManifestHistory,
      parentManifestHistory: [...verifiedByHash.values()],
    });
    verifiedKekStates.push(verifiedKekState);
  }

  observeAccessManifestCheckpoints(checkpointContext, {
    verifiedHeads: verifiedPath,
    verifiedManifests: verifiedContainerManifestsForBundles(
      bundlesByHash,
      verifiedByHash,
    ),
  });

  checkpointContext.heldContainerHeads.push(...verifiedPath);
  return verifiedPath;
}

export function verifyContainerWriterProjection(
  input: ContainerWriterProjectionVerificationInput,
): Promise<VerifiedContainerAccessManifest[]> {
  return verifyWithHeldBundleRecovery(input, () =>
    verifyContainerWriterProjectionOnce(input),
  );
}

async function verifyContainerWriterProjectionOnce(
  input: ContainerWriterProjectionVerificationInput,
): Promise<VerifiedContainerAccessManifest[]> {
  try {
    assertProjectionVerificationCurrent(input.stillCurrent);
    const verifiedByHash =
      input.verifiedByHash ??
      new Map<string, VerifiedContainerAccessManifest>();
    const guardedInput = {
      ...withGenerationGuardedPolicyWarmer(input),
      verifiedByHash,
    };
    const checkpointContext = createProjectionCheckpointContext({
      execSql: input.execSql,
      openPrincipalPolicyBundleReader: input.openPrincipalPolicyBundleReader,
      organizationId: input.projection.organizationId,
    });
    const verifiedPath = await verifyContainerWriterProjectionWithContext(
      guardedInput,
      checkpointContext,
    );
    assertProjectionVerificationCurrent(input.stillCurrent);
    observeVerifiedProjectionBundles(
      checkpointContext,
      collectContainerProjectionBundles(input.projection),
      verifiedByHash,
    );
    observeVerifiedKekLevels(checkpointContext, [input.projection]);
    await finalizeProjectionCheckpoints(checkpointContext, input);
    assertProjectionVerificationCurrent(input.stillCurrent);
    return verifiedPath;
  } catch (error) {
    throwKeyingVerificationShapeFailure(error);
  }
}

export function collectContainerWriterProjectionPrincipalPolicies(
  input: ContainerWriterProjectionVerificationInput,
): Promise<PrincipalPolicyCurrentEvidence[]> {
  return verifyWithHeldBundleRecovery(input, () =>
    collectContainerWriterProjectionPrincipalPoliciesOnce(input),
  );
}

async function collectContainerWriterProjectionPrincipalPoliciesOnce(
  input: ContainerWriterProjectionVerificationInput,
): Promise<PrincipalPolicyCurrentEvidence[]> {
  try {
    assertProjectionVerificationCurrent(input.stillCurrent);
    const warmReferencedPrincipalPolicies =
      generationGuardedPrincipalPolicyWarmer(
        input.warmReferencedPrincipalPolicies,
        input.stillCurrent,
      );
    const principalPolicyCache: PrincipalPolicyCache =
      input.principalPolicyCache ?? new Map();
    const verifiedByHash =
      input.verifiedByHash ??
      new Map<string, VerifiedContainerAccessManifest>();
    const checkpointContext = createProjectionCheckpointContext({
      execSql: input.execSql,
      openPrincipalPolicyBundleReader: input.openPrincipalPolicyBundleReader,
      organizationId: input.projection.organizationId,
    });
    const verifiedPath = await verifyContainerWriterProjectionWithContext(
      {
        principalPolicyCache,
        projection: input.projection,
        verifiedByHash,
        resolveUserKey: input.resolveUserKey,
        warmReferencedPrincipalPolicies,
      },
      checkpointContext,
    );
    assertProjectionVerificationCurrent(input.stillCurrent);

    const policies = await collectPrincipalPoliciesForContainerPaths({
      checkpointContext,
      organizationId: input.projection.organizationId,
      paths: [verifiedPath],
      principalPolicyCache,
      resolveUserKey: input.resolveUserKey,
      warmReferencedPrincipalPolicies,
    });
    assertProjectionVerificationCurrent(input.stillCurrent);
    observeVerifiedProjectionBundles(
      checkpointContext,
      collectContainerProjectionBundles(input.projection),
      verifiedByHash,
    );
    observeVerifiedKekLevels(checkpointContext, [input.projection]);
    await finalizeProjectionCheckpoints(checkpointContext, input);
    assertProjectionVerificationCurrent(input.stillCurrent);
    return policies;
  } catch (error) {
    throwKeyingVerificationShapeFailure(error);
  }
}

export function addContainerWriterProjectionBundles(
  bundlesByHash: Map<string, AccessManifestBundleWireResponse>,
  projection: ContainerWriterProjectionResponse,
  label: string,
): void {
  for (const [index, bundle] of projection.path.entries()) {
    addBundleByHash(bundlesByHash, bundle, `${label} path[${index}]`);
  }
  for (const [kekIndex, kek] of projection.containerKeks.entries()) {
    for (const [i, bundle] of kek.containerManifestHistory.entries()) {
      addBundleByHash(
        bundlesByHash,
        bundle,
        `${label} KEK[${kekIndex}] history[${i}]`,
      );
    }
  }
}

async function collectPrincipalPoliciesForContainerPaths(input: {
  checkpointContext: ProjectionCheckpointContext;
  organizationId: string;
  paths: readonly (readonly VerifiedContainerAccessManifest[] | undefined)[];
  principalPolicyCache: PrincipalPolicyCache;
  resolveUserKey: ProjectionUserKeyResolver;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}): Promise<PrincipalPolicyCurrentEvidence[]> {
  return collectReferencedPrincipalPolicies({
    ...input,
    references: input.paths.flatMap((path) =>
      (path ?? []).flatMap(
        (manifest) => manifest.state.referencedPrincipalHeads,
      ),
    ),
  });
}
