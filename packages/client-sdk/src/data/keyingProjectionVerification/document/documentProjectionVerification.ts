import type {
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedDocumentLinkSetManifest,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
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
import { verifyContainerManifestPath } from "../container/containerPathVerification";
import {
  addContainerWriterProjectionBundles,
  verifiedContainerManifestsForBundles,
  verifyContainerWriterProjectionWithContext,
} from "../container/containerProjectionVerification";
import { rejectPurgedDocumentProjection } from "../documentPurge/documentPurgeCheckpointEnforcement";
import { throwKeyingVerificationShapeFailure } from "../error";
import { verifyProjectionAuthorizationEvidence } from "../principalPolicy/projectionAuthorizationEvidence";
import { readAccessManifest } from "../readers";
import type {
  OpenPrincipalPolicyBundleReader,
  PrincipalPolicyCache,
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../types";
import { withGenerationGuardedPolicyWarmer } from "../types";
import { documentContainerProjections } from "./documentContainerProjections";
import { verifyDocumentContentKeyBundleAuthorization } from "./documentContentKeyBundleVerification";
import { verifyDocumentProjectionManifests } from "./documentManifestVerification";
import {
  assertLinkedContainerPublicPathsConsistentWithDocument,
  verifyLinkedContainerPublicPaths,
} from "./linkedContainerPublicPaths";

type VerifiedManifestMap = Map<string, VerifiedContainerAccessManifest>;
type PolicyWarmer = ReferencedPrincipalPolicyWarmer | undefined;

function readDocumentProjectionContainerPaths(
  projection: DocumentWriterProjectionResponse,
): AccessManifestBundleWireResponse[][] {
  return [
    ...projection.documentManifestContainerPaths,
    ...projection.authorizingContainerPaths.map((path) => path.path),
    ...(projection.linkedContainerPublicPaths ?? []).map((entry) => entry.path),
  ];
}

function collectDocumentProjectionContainerBundles(
  projection: DocumentWriterProjectionResponse,
): Map<string, AccessManifestBundleWireResponse> {
  const bundlesByHash = new Map<string, AccessManifestBundleWireResponse>();
  for (const [index, authorizing] of documentContainerProjections(
    projection,
  ).entries()) {
    addContainerWriterProjectionBundles(
      bundlesByHash,
      authorizing,
      `Document writer projection authorizing path[${index}]`,
    );
  }
  for (const [index, path] of readDocumentProjectionContainerPaths(
    projection,
  ).entries()) {
    for (const [pathIndex, bundle] of path.entries()) {
      addBundleByHash(
        bundlesByHash,
        bundle,
        `Document writer projection dependency path[${index}][${pathIndex}]`,
      );
    }
  }
  for (const [
    index,
    bundle,
  ] of projection.documentContainerManifestHistory.entries()) {
    addBundleByHash(
      bundlesByHash,
      bundle,
      `Document writer projection container history[${index}]`,
    );
  }
  return bundlesByHash;
}

function recordContainerPathLeaf(
  containerPathByManifestHash: Map<
    string,
    readonly VerifiedContainerAccessManifest[]
  >,
  path: readonly VerifiedContainerAccessManifest[],
  overwrite: boolean,
): void {
  const leaf = path.at(-1);
  if (!leaf) return;
  if (overwrite || !containerPathByManifestHash.has(leaf.manifestHash)) {
    containerPathByManifestHash.set(leaf.manifestHash, path);
  }
}

async function verifyDocumentDependencyContainerPaths(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly bundlesByHash: ReadonlyMap<string, AccessManifestBundleWireResponse>;
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly containerPathByManifestHash: Map<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly paths: readonly (readonly AccessManifestBundleWireResponse[])[];
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly verifiedByHash: Map<string, VerifiedContainerAccessManifest>;
  readonly warmReferencedPrincipalPolicies?: PolicyWarmer;
}): Promise<void> {
  // Grouping supplies evidence only; each signed artifact selects its citations.
  for (const [index, path] of input.paths.entries()) {
    // Historical dependency evidence is verified without current checkpoint
    // enforcement. Its grouping cannot substitute an uncited ancestor into
    // document or content-write authorization.
    const verifiedPath = await verifyContainerManifestPath({
      authorizationEvidence: input.authorizationEvidence,
      requireAuthorizationEvidence: true,
      servedAsCurrent: false,
      authorizationMembership: "referenced",
      bundlesByHash: input.bundlesByHash,
      checkpointContext: input.checkpointContext,
      enforceLocalCheckpoints: false,
      label: `Document writer projection dependency path[${index}]`,
      path,
      principalPolicyCache: input.principalPolicyCache,
      resolveUserKey: input.resolveUserKey,
      verifiedByHash: input.verifiedByHash,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    });
    // The authorizing path recorded for the same leaf takes precedence.
    recordContainerPathLeaf(
      input.containerPathByManifestHash,
      verifiedPath,
      false,
    );
  }
}

async function verifyProjectionContainerPaths(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly projection: DocumentWriterProjectionResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly verifiedByHash?: VerifiedManifestMap | undefined;
  readonly warmReferencedPrincipalPolicies?: PolicyWarmer;
}): Promise<{
  readonly containerPathByManifestHash: Map<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly verifiedAuthorizingPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
  readonly verifiedByHash: Map<string, VerifiedContainerAccessManifest>;
  readonly verifiedPublicPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
}> {
  const bundlesByHash = collectDocumentProjectionContainerBundles(
    input.projection,
  );
  const containerPathByManifestHash = new Map<
    string,
    readonly VerifiedContainerAccessManifest[]
  >();
  // Reuse a caller-supplied cache when provided so a later unwrap pass over the
  // same authorizing container paths does not re-verify identical manifests.
  const verifiedByHash =
    input.verifiedByHash ?? new Map<string, VerifiedContainerAccessManifest>();
  const authorizingContainerIds = new Set<string>();
  const verifiedAuthorizingPaths: (readonly VerifiedContainerAccessManifest[])[] =
    [];
  for (const projection of documentContainerProjections(input.projection)) {
    authorizingContainerIds.add(projection.containerId);
    const path = await verifyContainerWriterProjectionWithContext(
      {
        authorizationEvidence: input.authorizationEvidence,
        principalPolicyCache: input.principalPolicyCache,
        projection,
        resolveUserKey: input.resolveUserKey,
        verifiedByHash,
        warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      },
      input.checkpointContext,
    );
    verifiedAuthorizingPaths.push(path);
    recordContainerPathLeaf(containerPathByManifestHash, path, true);
    for (const manifest of path) {
      verifiedByHash.set(manifest.manifestHash, manifest);
    }
  }
  const {
    verifiedHeads: verifiedPublicHeads,
    verifiedPaths: verifiedPublicPaths,
  } = await verifyLinkedContainerPublicPaths({
    authorizationEvidence: input.authorizationEvidence,
    authorizingContainerIds,
    bundlesByHash,
    checkpointContext: input.checkpointContext,
    paths: input.projection.linkedContainerPublicPaths ?? [],
    principalPolicyCache: input.principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    verifiedByHash,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  for (const verifiedPath of verifiedPublicPaths) {
    recordContainerPathLeaf(containerPathByManifestHash, verifiedPath, false);
  }
  await verifyDocumentDependencyContainerPaths({
    authorizationEvidence: input.authorizationEvidence,
    bundlesByHash,
    checkpointContext: input.checkpointContext,
    containerPathByManifestHash,
    paths: input.projection.documentManifestContainerPaths,
    principalPolicyCache: input.principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    verifiedByHash,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });

  // Keep every verified head as evidence. Events and content headers select
  // their own signed paths through resolveEventContainerPaths.
  for (const [hash, manifest] of verifiedByHash) {
    if (!containerPathByManifestHash.has(hash)) {
      containerPathByManifestHash.set(hash, [manifest]);
    }
  }

  observeAccessManifestCheckpoints(input.checkpointContext, {
    verifiedHeads: [...verifiedPublicHeads],
    verifiedManifests: verifiedContainerManifestsForBundles(
      bundlesByHash,
      verifiedByHash,
    ),
  });

  return {
    containerPathByManifestHash,
    verifiedAuthorizingPaths,
    verifiedByHash,
    verifiedPublicPaths,
  };
}

interface DocumentWriterProjectionVerificationInput {
  readonly execSql: ExecSql;
  readonly openPrincipalPolicyBundleReader: OpenPrincipalPolicyBundleReader;
  readonly persistVerificationCheckpoints?: boolean | undefined;
  readonly principalPolicyCache?: PrincipalPolicyCache | undefined;
  readonly projection: DocumentWriterProjectionResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly verifiedByHash?: VerifiedManifestMap | undefined;
  readonly warmReferencedPrincipalPolicies?: PolicyWarmer;
}
export interface DocumentWriterProjectionAuthorization {
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly documentManifestByHash: ReadonlyMap<
    string,
    VerifiedDocumentLinkSetManifest
  >;
  readonly headManifest?: VerifiedDocumentLinkSetManifest | undefined;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}

interface VerifiedDocumentWriterProjectionResult {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly headManifest: VerifiedDocumentLinkSetManifest;
}

async function verifyDocumentWriterProjectionWithContext(
  input: Omit<DocumentWriterProjectionVerificationInput, "execSql">,
  checkpointContext: ProjectionCheckpointContext,
): Promise<VerifiedDocumentWriterProjectionResult> {
  const principalPolicyCache =
    input.principalPolicyCache ?? new Map<string, VerifiedPrincipalPolicy>();
  const containerBundles = collectDocumentProjectionContainerBundles(
    input.projection,
  );
  await preloadLocalAccessManifestCheckpoints({
    bundles: [input.projection.documentManifest, ...containerBundles.values()],
    execSql: checkpointContext.execSql,
    localCheckpoints: checkpointContext.localCheckpoints,
  });
  const authorizationEvidence = await verifyProjectionAuthorizationEvidence({
    bundles: [
      input.projection.documentManifest,
      ...input.projection.documentManifestHistory,
      ...containerBundles.values(),
    ],
    checkpointContext,
    policyEvidence: input.projection.policyEvidence,
    organizationId: readAccessManifest(
      input.projection.documentManifest.manifest,
      "Document projection manifest",
    ).organizationId,
    principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  const {
    containerPathByManifestHash,
    verifiedAuthorizingPaths,
    verifiedByHash: verifiedContainerManifests,
    verifiedPublicPaths,
  } = await verifyProjectionContainerPaths({
    authorizationEvidence,
    checkpointContext,
    principalPolicyCache,
    projection: input.projection,
    resolveUserKey: input.resolveUserKey,
    verifiedByHash: input.verifiedByHash,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  const { headFloors, headManifest, verifiedByHash } =
    await verifyDocumentProjectionManifests({
      authorizationEvidence,
      checkpointContext,
      containerPathByManifestHash,
      principalPolicyCache,
      projection: input.projection,
      resolveUserKey: input.resolveUserKey,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    });
  assertLinkedContainerPublicPathsConsistentWithDocument({
    headFloors,
    headManifest,
    manifestsByHash: verifiedContainerManifests,
    verifiedAuthorizingPaths,
    verifiedPaths: verifiedPublicPaths,
  });
  await verifyDocumentContentKeyBundleAuthorization({
    bundle: input.projection.contentKeyBundle,
    containerPathByManifestHash,
    documentManifestByHash: verifiedByHash,
    headManifest,
    principalPolicies: authorizationEvidence,
    resolveUserKey: input.resolveUserKey,
  });
  await rejectPurgedDocumentProjection(
    headManifest.state.documentId,
    checkpointContext.execSql,
  );

  observeAccessManifestCheckpoints(checkpointContext, {
    verifiedHeads: [headManifest],
    verifiedManifests: [...verifiedByHash.values()],
  });

  return {
    authorization: {
      containerPathByManifestHash,
      documentManifestByHash: verifiedByHash,
      headManifest,
      principalPolicies: authorizationEvidence,
    },
    headManifest,
  };
}

/** Each served bundle, document and container, whose manifest verified. */
function observeVerifiedDocumentProjectionBundles(
  checkpointContext: ProjectionCheckpointContext,
  projection: DocumentWriterProjectionResponse,
  authorization: DocumentWriterProjectionAuthorization,
): void {
  observeVerifiedProjectionBundles(
    checkpointContext,
    new Map(
      [projection.documentManifest, ...projection.documentManifestHistory].map(
        (bundle) => [bundle.manifestHash, bundle],
      ),
    ),
    authorization.documentManifestByHash,
  );
  observeVerifiedProjectionBundles(
    checkpointContext,
    collectDocumentProjectionContainerBundles(projection),
    new Map(
      [...authorization.containerPathByManifestHash.values()]
        .flat()
        .map((manifest) => [manifest.manifestHash, manifest]),
    ),
  );
  observeVerifiedKekLevels(
    checkpointContext,
    projection.authorizingContainerPaths,
  );
}

export function verifyDocumentWriterProjection(
  input: DocumentWriterProjectionVerificationInput,
): Promise<VerifiedDocumentLinkSetManifest> {
  return verifyWithHeldBundleRecovery(input, () =>
    verifyDocumentWriterProjectionOnce(input),
  );
}

async function verifyDocumentWriterProjectionOnce(
  input: DocumentWriterProjectionVerificationInput,
): Promise<VerifiedDocumentLinkSetManifest> {
  const checkpointContext = createProjectionCheckpointContext({
    execSql: input.execSql,
    openPrincipalPolicyBundleReader: input.openPrincipalPolicyBundleReader,
  });
  const verified = await verifyDocumentWriterProjectionWithContext(
    withGenerationGuardedPolicyWarmer(input),
    checkpointContext,
  );
  observeVerifiedDocumentProjectionBundles(
    checkpointContext,
    input.projection,
    verified.authorization,
  );
  await finalizeProjectionCheckpoints(checkpointContext, input);
  return verified.headManifest;
}

export function verifyDocumentWriterProjectionAuthorization(
  input: DocumentWriterProjectionVerificationInput,
): Promise<DocumentWriterProjectionAuthorization> {
  return verifyWithHeldBundleRecovery(input, () =>
    verifyDocumentWriterProjectionAuthorizationOnce(input),
  );
}

async function verifyDocumentWriterProjectionAuthorizationOnce(
  input: DocumentWriterProjectionVerificationInput,
): Promise<DocumentWriterProjectionAuthorization> {
  try {
    const checkpointContext = createProjectionCheckpointContext({
      execSql: input.execSql,
      openPrincipalPolicyBundleReader: input.openPrincipalPolicyBundleReader,
    });
    const verified = await verifyDocumentWriterProjectionWithContext(
      withGenerationGuardedPolicyWarmer(input),
      checkpointContext,
    );
    observeVerifiedDocumentProjectionBundles(
      checkpointContext,
      input.projection,
      verified.authorization,
    );
    await finalizeProjectionCheckpoints(checkpointContext, input);
    return verified.authorization;
  } catch (error) {
    throwKeyingVerificationShapeFailure(error);
  }
}
