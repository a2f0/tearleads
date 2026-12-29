import type {
  OrganizationProvisioningResponse,
  ProjectionPolicyEvidenceWireResponse,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import type { ApiServiceRuntime } from "../runtime";
import {
  type DocumentContentKeyEpochRef,
  dekRefKey,
  loadContainerDeletePurgeLeaves,
  loadDocumentContentKeyBundleLeaves,
  loadGenesisOrganizationPolicyLeaves,
  loadRegistrationUserLeaves,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import {
  loadAccessManifestLeavesByHash,
  loadPrincipalPolicyLeaves,
  type PrincipalPolicyTransparencyRef,
  resolveRuntimeActiveTransparencyLogId,
  resolveServiceTransparencyProof,
  type TransparencyProofResolutionOptions,
  wrapPostCommitProofError,
} from "./proofAttachment";

export type { DocumentContentKeyEpochRef };

function collectProvisioningManifestAndDekRefs(
  response: OrganizationProvisioningResponse,
): {
  readonly dekRefs: DocumentContentKeyEpochRef[];
  readonly manifestHashes: string[];
} {
  const containersWithMeta = [
    response.organizationMetadataContainer,
    ...(response.rosterProfileContainer
      ? [response.rosterProfileContainer]
      : []),
    ...response.systemContainers,
  ];
  const docs = [
    response.rootMetadataDocument,
    ...containersWithMeta.map((entry) => entry.metadataDocument),
    ...(response.organizationProfileDocument
      ? [response.organizationProfileDocument]
      : []),
    ...(response.rosterProfileDocument ? [response.rosterProfileDocument] : []),
  ];
  const manifestHashes = uniqueOrderedStrings([
    response.rootMetadataAccessStateHash,
    ...containersWithMeta.map(
      (entry) => entry.container.manifestHead.manifestHash,
    ),
    ...docs.map((doc) => doc.manifestHash),
  ]);
  const dekRefs = docs.map((doc) => ({
    contentKeyEpoch: doc.contentKeyEpoch,
    documentId: doc.id,
  }));
  return { dekRefs, manifestHashes };
}

/**
 * Resolves the transparency proof for `POST /auth/register` or
 * `POST /organizations` dynamically after commit and post-commit publishes.
 * Never persisted inside replay caches so retries always receive fresh proofs.
 */
export async function resolveProvisioningTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly includeUserRegistration?: boolean | undefined;
    readonly response: OrganizationProvisioningResponse;
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const postCommit = options.postCommit ?? false;
  try {
    const { dekRefs, manifestHashes } = collectProvisioningManifestAndDekRefs(
      input.response,
    );
    const [userLeaves, policyLeaves, manifestLeaves, dekLeaves] =
      await Promise.all([
        input.includeUserRegistration
          ? loadRegistrationUserLeaves(runtime.db, input.response.userId)
          : Promise.resolve<CanonicalTransparencyLeaf[]>([]),
        loadGenesisOrganizationPolicyLeaves(
          runtime.db,
          input.response.organizationId,
        ),
        loadAccessManifestLeavesByHash(runtime.db, manifestHashes),
        loadDocumentContentKeyBundleLeaves(runtime.db, dekRefs),
      ]);
    return await resolveServiceTransparencyProof(
      runtime,
      [...userLeaves, ...policyLeaves, ...manifestLeaves, ...dekLeaves],
      options,
    );
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}

/**
 * Resolves a priority-budgeted transparency proof for container mutations and
 * `GET /containers/{containerId}/kek-log`: purge leaves, DEK bundles, and
 * primary manifests are always prioritized before carried-rekey or history
 * manifests up to `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024).
 */
export async function resolveContainerManifestTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly dekRefs?: readonly DocumentContentKeyEpochRef[] | undefined;
    readonly manifestHashes?: readonly string[] | undefined;
    readonly priorityManifestHashes?: readonly string[] | undefined;
    readonly purgeLeaves?: readonly CanonicalTransparencyLeaf[] | undefined;
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const postCommit = options.postCommit ?? false;
  try {
    const purgeLeaves = input.purgeLeaves ?? [];
    const uniqueDeks = [
      ...new Map(
        (input.dekRefs ?? []).map((ref) => [dekRefKey(ref), ref]),
      ).values(),
    ];
    const remainingBudget = Math.max(
      0,
      MAX_ENVELOPE_REQUIRED_LEAVES - purgeLeaves.length - uniqueDeks.length,
    );
    const orderedManifestHashes = uniqueOrderedStrings([
      ...(input.priorityManifestHashes ?? []),
      ...(input.manifestHashes ?? []),
    ]).slice(0, remainingBudget);
    if (
      purgeLeaves.length === 0 &&
      uniqueDeks.length === 0 &&
      orderedManifestHashes.length === 0
    ) {
      return undefined;
    }
    const [dekLeaves, manifestLeaves] = await Promise.all([
      loadDocumentContentKeyBundleLeaves(runtime.db, uniqueDeks),
      loadAccessManifestLeavesByHash(runtime.db, orderedManifestHashes),
    ]);
    return await resolveServiceTransparencyProof(
      runtime,
      [...purgeLeaves, ...dekLeaves, ...manifestLeaves],
      options,
    );
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}

function collectOrderedPolicyRefs(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceWireResponse>>,
): PrincipalPolicyTransparencyRef[] {
  const dedup = new Map<string, PrincipalPolicyTransparencyRef>();
  const add = (ref: PrincipalPolicyTransparencyRef) => {
    dedup.set(`${ref.principalType}:${ref.principalId}:${ref.stateHash}`, ref);
  };
  for (const evidence of Object.values(byOrg)) {
    if (evidence.organization) {
      add(evidence.organization.head);
    }
    for (const payload of evidence.organizationPayloads) {
      add(payload.reference);
    }
  }
  for (const evidence of Object.values(byOrg)) {
    for (const group of evidence.groups) {
      add(group.head);
    }
  }
  return [...dedup.values()];
}

/**
 * Resolves a priority-budgeted transparency proof for batch writer-projection
 * queries (`POST /containers/writer-projections/query` and
 * `POST /documents/writer-projections/query`), fitting up to
 * `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024) leaves in strict priority order:
 * deletion purge proofs -> DEK bundles -> organization/group policy heads ->
 * queried item head manifests -> remaining cited/omitted manifest history.
 */
export async function resolveWriterProjectionBatchTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly containerDeletions?:
      | readonly {
          readonly containerId: string;
          readonly organizationId: string;
          readonly prevHash: string;
        }[]
      | undefined;
    readonly dekRefs: readonly DocumentContentKeyEpochRef[];
    readonly manifestHashes: readonly string[];
    readonly policyEvidenceByOrganization: Readonly<
      Record<string, ProjectionPolicyEvidenceWireResponse>
    >;
    readonly priorityManifestHashes: readonly string[];
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const deletions = input.containerDeletions ?? [];
  const uniqueDeks = [
    ...new Map(input.dekRefs.map((ref) => [dekRefKey(ref), ref])).values(),
  ];
  const allPolicyRefs = collectOrderedPolicyRefs(
    input.policyEvidenceByOrganization,
  );
  const allManifestHashes = uniqueOrderedStrings([
    ...input.priorityManifestHashes,
    ...input.manifestHashes,
  ]);
  if (
    deletions.length === 0 &&
    uniqueDeks.length === 0 &&
    allPolicyRefs.length === 0 &&
    allManifestHashes.length === 0
  ) {
    return undefined;
  }

  let budget = MAX_ENVELOPE_REQUIRED_LEAVES;
  const budgetedDeletions = deletions.slice(0, budget);
  budget -= budgetedDeletions.length;
  const budgetedDeks = uniqueDeks.slice(0, budget);
  budget -= budgetedDeks.length;
  const budgetedPolicies = allPolicyRefs.slice(0, budget);
  budget -= budgetedPolicies.length;
  const budgetedManifests = allManifestHashes.slice(0, budget);

  const [purgeLeaves, dekLeaves, policyLeaves, manifestLeaves] =
    await Promise.all([
      loadContainerDeletePurgeLeaves(runtime.db, budgetedDeletions),
      loadDocumentContentKeyBundleLeaves(runtime.db, budgetedDeks),
      loadPrincipalPolicyLeaves(runtime.db, budgetedPolicies),
      loadAccessManifestLeavesByHash(runtime.db, budgetedManifests),
    ]);
  return resolveServiceTransparencyProof(
    runtime,
    [...purgeLeaves, ...dekLeaves, ...policyLeaves, ...manifestLeaves],
    options,
  );
}
