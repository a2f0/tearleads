import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { ExecSql } from "../../sqlite/sqlSchema";
import {
  createProjectionCheckpointContext,
  finalizeProjectionCheckpoints,
  observeVerifiedKekLevels,
  observeVerifiedProjectionBundles,
} from "../checkpoints/checkpointContext";
import { verifyWithHeldBundleRecovery } from "../checkpoints/heldBundleRecovery";
import { verifyProjectionAuthorizationEvidence } from "../principalPolicy/projectionAuthorizationEvidence";
import { projectionLifetimeGuard } from "../projectionLifetimes";
import type {
  OpenPrincipalPolicyBundleReader,
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../types";
import { assertProjectionVerificationCurrent } from "../types";
import { verifyContainerManifestPath } from "./containerPathVerification";
import { addContainerWriterProjectionBundles } from "./containerProjectionVerification";

interface ContainerDestinationProjectionInput {
  readonly execSql: ExecSql;
  readonly openPrincipalPolicyBundleReader: OpenPrincipalPolicyBundleReader;
  readonly projection: ContainerWriterProjectionResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly warmReferencedPrincipalPolicies?:
    | ReferencedPrincipalPolicyWarmer
    | undefined;
}

interface VerifiedContainerDestination {
  readonly path: VerifiedContainerAccessManifest[];
  /** Every manifest verified on the way, including each head's lineage. */
  readonly verifiedByHash: ReadonlyMap<string, VerifiedContainerAccessManifest>;
}

/** Authenticate immutable destination roles without advancing write-authority pins. */
export function verifyContainerDestinationProjection(
  input: ContainerDestinationProjectionInput,
): Promise<VerifiedContainerDestination> {
  return verifyWithHeldBundleRecovery(input, () =>
    verifyContainerDestinationProjectionOnce(input),
  );
}

async function verifyContainerDestinationProjectionOnce(
  input: ContainerDestinationProjectionInput,
): Promise<VerifiedContainerDestination> {
  const bundlesByHash = new Map<string, AccessManifestBundleWireResponse>();
  addContainerWriterProjectionBundles(
    bundlesByHash,
    input.projection,
    "Container destination",
  );
  const verifiedByHash = new Map<string, VerifiedContainerAccessManifest>();
  const checkpointContext = createProjectionCheckpointContext({
    execSql: input.execSql,
    openPrincipalPolicyBundleReader: input.openPrincipalPolicyBundleReader,
    organizationId: input.projection.organizationId,
  });
  const principalPolicyCache = new Map();
  const authorizationEvidence = await verifyProjectionAuthorizationEvidence({
    bundles: [...bundlesByHash.values()],
    checkpointContext,
    policyEvidence: input.projection.policyEvidence,
    organizationId: input.projection.organizationId,
    principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
  const path = await verifyContainerManifestPath({
    authorizationEvidence,
    requireAuthorizationEvidence: true,
    authorizationMembership: "referenced",
    bundlesByHash,
    checkpointContext,
    enforceLocalCheckpoints: false,
    servedAsCurrent: false,
    label: "Container destination",
    path: input.projection.path,
    principalPolicyCache,
    resolveUserKey: input.resolveUserKey,
    verifiedByHash,
  });
  const current = projectionLifetimeGuard(
    checkpointContext,
    input.stillCurrent,
  );
  // Authenticated bytes, not authority: a later read may cite them.
  observeVerifiedProjectionBundles(
    checkpointContext,
    bundlesByHash,
    verifiedByHash,
  );
  for (const kek of input.projection.containerKeks) {
    if ((kek.containerKeyEpoch === 1) !== (kek.keyring === null)) {
      checkpointContext.unverifiedKekLevels.add(kek);
    }
  }
  // Destination roles never unwrap these levels; a citation refills them only
  // where the API's current level has the same digest, and the reading
  // verification then checks them like served bytes.
  observeVerifiedKekLevels(checkpointContext, [input.projection]);
  await finalizeProjectionCheckpoints(checkpointContext, {
    stillCurrent: current,
    persistVerificationCheckpoints: false,
  });
  assertProjectionVerificationCurrent(current);
  return { path, verifiedByHash };
}
