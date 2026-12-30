import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  ProjectionPolicyEvidenceResponse,
  ProjectionPolicyEvidenceWireResponse,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { projectionPolicyReferences } from "../../workflows/principals/projectionPolicyReferences";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  resolveCommittedTransparencyLeafHashes,
  resolveTransparencySigningKey,
} from "../../workflows/transparency/proofEnvelope";
import { TransparencyLogError } from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";
import {
  type DocumentContentKeyEpochRef,
  dekRefKey,
  loadContainerDeletePurgeLeaves,
  loadDocumentContentKeyBundleLeaves,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import { resolveWriterProjectionBatchTransparencyProof } from "./objectProofAttachment";
import {
  loadAccessManifestLeavesByHash,
  loadPrincipalPolicyLeaves,
  type PrincipalPolicyTransparencyRef,
  resolveRuntimeActiveTransparencyLogId,
  TransparencyProofServiceError,
} from "./proofAttachment";

export interface ContainerDeletionProofRef {
  readonly containerId: string;
  readonly organizationId: string;
  readonly prevHash: string;
}

export interface BatchItemLeafDependencies {
  readonly containerDeletion?: ContainerDeletionProofRef | undefined;
  readonly dekRefs: readonly DocumentContentKeyEpochRef[];
  readonly manifestBundles: readonly AccessManifestBundleWireResponse[];
  readonly metadataDekRef?: DocumentContentKeyEpochRef | undefined;
  readonly metadataManifestBundles?:
    | readonly AccessManifestBundleWireResponse[]
    | undefined;
  readonly organizationId: string;
}

interface ProvableLeafSets {
  readonly deletions: ReadonlySet<string>;
  readonly deks: ReadonlySet<string>;
  readonly manifests: ReadonlySet<string>;
  readonly policies: ReadonlySet<string>;
}

interface PreparedLeafEntry {
  readonly key: string;
  readonly kind: CanonicalTransparencyLeaf["leafKind"];
  readonly leafHash: string;
}

function policyRefKey(ref: PrincipalPolicyTransparencyRef): string {
  return `${ref.principalType}:${ref.principalId}:${ref.stateHash}`;
}

function leafIdentityKey(leaf: CanonicalTransparencyLeaf): string | null {
  switch (leaf.leafKind) {
    case "access_manifest_head":
      return leaf.manifestHash;
    case "document_content_key_bundle":
      return dekRefKey(leaf);
    case "principal_policy_head":
      return policyRefKey(leaf);
    case "purge_proof":
      return leaf.objectKind === "container" ? leaf.objectId : null;
    default:
      return null;
  }
}

function partitionProvableLeafSets(
  prepared: readonly PreparedLeafEntry[],
  committedHashes: ReadonlySet<string>,
): ProvableLeafSets {
  const deletions = new Set<string>();
  const deks = new Set<string>();
  const manifests = new Set<string>();
  const policies = new Set<string>();
  for (const entry of prepared) {
    if (!committedHashes.has(entry.leafHash)) continue;
    switch (entry.kind) {
      case "purge_proof":
        deletions.add(entry.key);
        break;
      case "document_content_key_bundle":
        deks.add(entry.key);
        break;
      case "access_manifest_head":
        manifests.add(entry.key);
        break;
      case "principal_policy_head":
        policies.add(entry.key);
        break;
      default:
        break;
    }
  }
  return { deletions, deks, manifests, policies };
}

async function prepareCandidateLeaves(
  leaves: readonly CanonicalTransparencyLeaf[],
): Promise<PreparedLeafEntry[]> {
  const prepared: PreparedLeafEntry[] = [];
  for (const leaf of leaves) {
    const key = leafIdentityKey(leaf);
    if (!key) continue;
    const prep = await prepareCanonicalTransparencyLeaf(leaf);
    prepared.push({ key, kind: leaf.leafKind, leafHash: prep.leafHash });
  }
  return prepared;
}

async function resolveCommittedLeafSets(
  runtime: ApiServiceRuntime,
  input: {
    readonly deletions: readonly ContainerDeletionProofRef[];
    readonly deks: readonly DocumentContentKeyEpochRef[];
    readonly manifestHashes: readonly string[];
    readonly policyRefs: readonly PrincipalPolicyTransparencyRef[];
  },
): Promise<ProvableLeafSets> {
  const empty: ProvableLeafSets = {
    deletions: new Set(),
    deks: new Set(),
    manifests: new Set(),
    policies: new Set(),
  };
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null) return empty;

  const [purgeLeaves, dekLeaves, policyLeaves, manifestLeaves] =
    await Promise.all([
      loadContainerDeletePurgeLeaves(runtime.db, input.deletions, {
        allowMissing: true,
      }),
      loadDocumentContentKeyBundleLeaves(
        runtime.db,
        [...new Map(input.deks.map((ref) => [dekRefKey(ref), ref])).values()],
        { allowMissing: true },
      ),
      loadPrincipalPolicyLeaves(
        runtime.db,
        [
          ...new Map(
            input.policyRefs.map((ref) => [policyRefKey(ref), ref]),
          ).values(),
        ],
        { allowMissing: true },
      ),
      loadAccessManifestLeavesByHash(
        runtime.db,
        uniqueOrderedStrings(input.manifestHashes),
        { allowMissing: true },
      ),
    ]);
  const prepared = await prepareCandidateLeaves([
    ...purgeLeaves,
    ...dekLeaves,
    ...policyLeaves,
    ...manifestLeaves,
  ]);
  if (prepared.length === 0) return empty;

  let committedHashes: ReadonlySet<string>;
  try {
    committedHashes = await resolveCommittedTransparencyLeafHashes({
      db: runtime.db,
      logId: activeLogId,
      reportFailure:
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      requiredLeafHashes: prepared.map((entry) => entry.leafHash),
      signingKey: () =>
        resolveTransparencySigningKey(
          activeLogId,
          runtime.transparencySigningKeys,
        ),
    });
  } catch (error) {
    if (error instanceof TransparencyLogError) {
      throw new TransparencyProofServiceError(
        error.message,
        error.status === 404 ? 503 : error.status,
        { cause: error },
      );
    }
    throw error;
  }
  return partitionProvableLeafSets(prepared, committedHashes);
}

function isOrganizationEvidenceProvable(
  evidence: ProjectionPolicyEvidenceResponse | undefined,
  provablePolicies: ReadonlySet<string>,
): boolean {
  if (!evidence) return true;
  if (
    evidence.organization &&
    !provablePolicies.has(policyRefKey(evidence.organization.head))
  ) {
    return false;
  }
  return evidence.organizationPayloads.every((payload) =>
    provablePolicies.has(policyRefKey(payload.reference)),
  );
}

function areBundlesAndReferencedGroupsProvable(
  bundles: readonly AccessManifestBundleWireResponse[],
  organizationId: string,
  evidence: ProjectionPolicyEvidenceResponse | undefined,
  provable: ProvableLeafSets,
): boolean {
  for (const bundle of bundles) {
    if (!provable.manifests.has(bundle.manifestHash)) {
      return false;
    }
  }
  const groupById = new Map(
    (evidence?.groups ?? []).map((entry) => [entry.head.principalId, entry]),
  );
  for (const ref of projectionPolicyReferences(bundles, organizationId)) {
    if (ref.principalType !== "group") continue;
    const groupEntry = groupById.get(ref.principalId);
    if (groupEntry && !provable.policies.has(policyRefKey(groupEntry.head))) {
      return false;
    }
  }
  return true;
}

function collectAllPolicyRefsFromEvidence(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceResponse>>,
): PrincipalPolicyTransparencyRef[] {
  const refs: PrincipalPolicyTransparencyRef[] = [];
  for (const evidence of Object.values(byOrg)) {
    if (evidence.organization) refs.push(evidence.organization.head);
    for (const payload of evidence.organizationPayloads) {
      refs.push(payload.reference);
    }
    for (const group of evidence.groups) refs.push(group.head);
  }
  return refs;
}

function prunePolicyEvidence(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceResponse>>,
  survivingOrgIds: ReadonlySet<string>,
  provablePolicies: ReadonlySet<string>,
): Record<string, ProjectionPolicyEvidenceResponse> {
  const pruned: Record<string, ProjectionPolicyEvidenceResponse> = {};
  for (const [orgId, evidence] of Object.entries(byOrg)) {
    if (!survivingOrgIds.has(orgId)) continue;
    pruned[orgId] = {
      ...evidence,
      groups: evidence.groups.filter((group) =>
        provablePolicies.has(policyRefKey(group.head)),
      ),
    };
  }
  return pruned;
}

function isBatchItemBaseProvable(
  desc: BatchItemLeafDependencies,
  evidence: ProjectionPolicyEvidenceResponse | undefined,
  provable: ProvableLeafSets,
): boolean {
  if (!isOrganizationEvidenceProvable(evidence, provable.policies)) {
    return false;
  }
  if (
    desc.containerDeletion &&
    !provable.deletions.has(desc.containerDeletion.containerId)
  ) {
    return false;
  }
  if (!desc.dekRefs.every((ref) => provable.deks.has(dekRefKey(ref)))) {
    return false;
  }
  return areBundlesAndReferencedGroupsProvable(
    desc.manifestBundles,
    desc.organizationId,
    evidence,
    provable,
  );
}

function isBatchItemMetadataProvable(
  desc: BatchItemLeafDependencies,
  evidence: ProjectionPolicyEvidenceResponse | undefined,
  provable: ProvableLeafSets,
): boolean {
  if (
    desc.metadataDekRef &&
    !provable.deks.has(dekRefKey(desc.metadataDekRef))
  ) {
    return false;
  }
  return areBundlesAndReferencedGroupsProvable(
    desc.metadataManifestBundles ?? [],
    desc.organizationId,
    evidence,
    provable,
  );
}

async function isolateUnprovableBatchItems<Item>(input: {
  readonly currentEvidence: Readonly<
    Record<string, ProjectionPolicyEvidenceResponse>
  >;
  readonly currentResults: readonly Item[];
  readonly describeItem: (item: Item) => BatchItemLeafDependencies | null;
  readonly runtime: ApiServiceRuntime;
  readonly toItemFailure: (item: Item) => Item;
  readonly toMetadataFailure?: ((item: Item) => Item) | undefined;
}): Promise<{
  readonly nextEvidence: Record<string, ProjectionPolicyEvidenceResponse>;
  readonly nextResults: Item[];
}> {
  const descriptors = input.currentResults.map(input.describeItem);
  const provable = await resolveCommittedLeafSets(input.runtime, {
    deletions: descriptors.flatMap((d) =>
      d?.containerDeletion ? [d.containerDeletion] : [],
    ),
    deks: descriptors.flatMap((d) =>
      d ? [...d.dekRefs, ...(d.metadataDekRef ? [d.metadataDekRef] : [])] : [],
    ),
    manifestHashes: descriptors.flatMap((d) =>
      d
        ? [
            ...d.manifestBundles.map((b) => b.manifestHash),
            ...(d.metadataManifestBundles ?? []).map((b) => b.manifestHash),
          ]
        : [],
    ),
    policyRefs: collectAllPolicyRefsFromEvidence(input.currentEvidence),
  });

  const survivingOrgIds = new Set<string>();
  let isolatedAny = false;
  const nextResults = input.currentResults.map((item, index) => {
    const desc = descriptors[index];
    if (!desc) return item;
    const evidence = input.currentEvidence[desc.organizationId];
    if (!isBatchItemBaseProvable(desc, evidence, provable)) {
      isolatedAny = true;
      return input.toItemFailure(item);
    }
    survivingOrgIds.add(desc.organizationId);
    const hasMeta =
      desc.metadataDekRef !== undefined ||
      desc.metadataManifestBundles !== undefined;
    if (
      hasMeta &&
      input.toMetadataFailure &&
      !isBatchItemMetadataProvable(desc, evidence, provable)
    ) {
      isolatedAny = true;
      return input.toMetadataFailure(item);
    }
    return item;
  });

  if (!isolatedAny) {
    throw new TransparencyProofServiceError(
      "Required transparency leaf is not committed in the signed log frontier",
      409,
    );
  }
  return {
    nextEvidence: prunePolicyEvidence(
      input.currentEvidence,
      survivingOrgIds,
      provable.policies,
    ),
    nextResults,
  };
}

/**
 * Resolves a batch writer-projection transparency proof with per-item `409`
 * quarantine/race isolation per `docs/keying-design/transparency-adr.md`:
 * healthy batches resolve in one single envelope call; only on a `409`
 * missing/quarantined leaf error are affected items mapped to per-item `409`
 * failures while unaffected items and organizations still receive verified
 * proofs. `503` infrastructure errors still fail closed for the whole batch.
 */
export async function resolveBatchProjectionWithIsolation<
  Item,
  Wire extends {
    readonly bundles: Readonly<Record<string, unknown>>;
    readonly omittedBundles: readonly string[];
    readonly policyEvidenceByOrganization: Readonly<
      Record<string, ProjectionPolicyEvidenceWireResponse>
    >;
  },
>(input: {
  readonly describeItem: (item: Item) => BatchItemLeafDependencies | null;
  readonly encode: (state: {
    readonly policyEvidenceByOrganization: Readonly<
      Record<string, ProjectionPolicyEvidenceResponse>
    >;
    readonly results: readonly Item[];
  }) => Promise<Wire>;
  readonly extractProofInputs: (wire: Wire) => {
    readonly containerDeletions?:
      | readonly ContainerDeletionProofRef[]
      | undefined;
    readonly dekRefs: readonly DocumentContentKeyEpochRef[];
    readonly priorityManifestHashes: readonly string[];
  };
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  readonly policyEvidenceByOrganization: Readonly<
    Record<string, ProjectionPolicyEvidenceResponse>
  >;
  readonly results: readonly Item[];
  readonly runtime: ApiServiceRuntime;
  readonly toItemFailure: (item: Item) => Item;
  readonly toMetadataFailure?: ((item: Item) => Item) | undefined;
}): Promise<Wire & { readonly transparencyProof?: TransparencyProofEnvelope }> {
  let currentResults = input.results;
  let currentEvidence = input.policyEvidenceByOrganization;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const wire = await input.encode({
      policyEvidenceByOrganization: currentEvidence,
      results: currentResults,
    });
    const proofInputs = input.extractProofInputs(wire);
    try {
      const transparencyProof =
        await resolveWriterProjectionBatchTransparencyProof(
          input.runtime,
          {
            ...proofInputs,
            manifestHashes: [
              ...Object.keys(wire.bundles),
              ...wire.omittedBundles,
            ],
            policyEvidenceByOrganization: wire.policyEvidenceByOrganization,
          },
          { knownCheckpoints: input.knownCheckpoints },
        );
      return transparencyProof === undefined
        ? wire
        : { ...wire, transparencyProof };
    } catch (error) {
      if (
        attempt > 0 ||
        !(error instanceof TransparencyProofServiceError) ||
        error.status !== 409
      ) {
        throw error;
      }
    }

    const isolated = await isolateUnprovableBatchItems({
      currentEvidence,
      currentResults,
      describeItem: input.describeItem,
      runtime: input.runtime,
      toItemFailure: input.toItemFailure,
      toMetadataFailure: input.toMetadataFailure,
    });
    currentResults = isolated.nextResults;
    currentEvidence = isolated.nextEvidence;
  }

  throw new TransparencyProofServiceError(
    "Required transparency leaf is not committed in the signed log frontier",
    409,
  );
}
