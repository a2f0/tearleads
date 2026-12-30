import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentPullBatchResultItem,
  type DocumentPurgeProofResponse,
  type ProjectionPolicyEvidenceResponse,
  type QueryDocumentPullsResponse,
  type TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import type { ApiServiceRuntime } from "../runtime";
import {
  collectKeptContentHeadLeaves,
  type DocumentContentHeadLeaf,
  enrichPullBatchResults,
  loadContentHeadsByUpdateIds,
  resolveCommittedContentHeadHashes,
} from "./contentHeadLeaves";
import {
  attachOverflowPolicyEvidencePrevStateHashes,
  type DocumentContentKeyEpochRef,
  dekRefKey,
  loadDocumentContentKeyBundleLeaves,
  loadDocumentContentKeyPreviousHashes,
  resolveCommittedLeafHashesOrThrow,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import {
  loadAccessManifestLeavesByHash,
  loadPrincipalPolicyLeaves,
  type PrincipalPolicyTransparencyRef,
  resolveRuntimeActiveTransparencyLogId,
  resolveServiceTransparencyProof,
  type TransparencyProofResolutionOptions,
  TransparencyProofServiceError,
  wrapPostCommitProofError,
} from "./proofAttachment";
import { deferItemsExceedingEnvelopeLeafBudget } from "./pullBatchDeferral";

const TRANSPARENCY_PROOF_UNAVAILABLE_MESSAGE =
  "Required transparency proof is unavailable for this item";

function collectOrderedPurgePolicyRefs(
  evidence: ProjectionPolicyEvidenceResponse,
): {
  readonly historicalPolicyRefs: PrincipalPolicyTransparencyRef[];
  readonly primaryPolicyRefs: PrincipalPolicyTransparencyRef[];
} {
  const seen = new Set<string>();
  const primaryPolicyRefs: PrincipalPolicyTransparencyRef[] = [];
  const historicalPolicyRefs: PrincipalPolicyTransparencyRef[] = [];
  const add = (
    target: PrincipalPolicyTransparencyRef[],
    ref: PrincipalPolicyTransparencyRef,
  ) => {
    const key = `${ref.principalType}:${ref.principalId}:${ref.stateHash}`;
    if (seen.has(key)) return;
    seen.add(key);
    target.push(ref);
  };
  if (evidence.organization) {
    add(primaryPolicyRefs, evidence.organization.head);
  }
  for (const group of evidence.groups) {
    add(primaryPolicyRefs, group.head);
  }
  for (const payload of evidence.organizationPayloads) {
    add(historicalPolicyRefs, payload.reference);
  }
  return { historicalPolicyRefs, primaryPolicyRefs };
}

function budgetDocumentPurgeLeafRefs(response: DocumentPurgeProofResponse) {
  const primaryManifests = uniqueOrderedStrings([
    response.documentManifest.manifestHash,
    ...response.authorizingContainerPath.map((bundle) => bundle.manifestHash),
  ]);
  const primaryManifestSet = new Set(primaryManifests);
  const remainingManifests = uniqueOrderedStrings([
    ...response.documentManifestPredecessors.map(
      (bundle) => bundle.manifestHash,
    ),
    ...response.documentContainerManifestHistory.map(
      (bundle) => bundle.manifestHash,
    ),
    ...response.documentManifestContainerPaths
      .flat()
      .map((bundle) => bundle.manifestHash),
  ]).filter((hash) => !primaryManifestSet.has(hash));
  const { historicalPolicyRefs, primaryPolicyRefs } =
    collectOrderedPurgePolicyRefs(response.policyEvidence);

  let budget = MAX_ENVELOPE_REQUIRED_LEAVES - 1;
  const take = <T>(items: readonly T[]): readonly T[] => {
    const taken = items.slice(0, budget);
    budget -= taken.length;
    return taken;
  };
  const budgetedPrimaryManifests = take(primaryManifests);
  const budgetedPrimaryPolicies = take(primaryPolicyRefs);
  const budgetedHistoricalPolicies = take(historicalPolicyRefs);
  const budgetedRemainingManifests = take(remainingManifests);
  return {
    manifestHashes: [
      ...budgetedPrimaryManifests,
      ...budgetedRemainingManifests,
    ],
    overflowPolicyRefs: [
      ...primaryPolicyRefs.slice(budgetedPrimaryPolicies.length),
      ...historicalPolicyRefs.slice(budgetedHistoricalPolicies.length),
    ],
    policyRefs: [...budgetedPrimaryPolicies, ...budgetedHistoricalPolicies],
  };
}

/**
 * Resolves a priority-budgeted Gate 3 transparency proof for
 * `POST /documents/{documentId}/purge` (`postCommit: true`) and
 * `GET /documents/{documentId}/purge` (`postCommit: false`), prioritizing
 * `purge_proof` -> terminal document manifest + authorizing container path ->
 * primary policy heads -> historical org policy payloads -> predecessor and
 * container manifest history up to `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024).
 */
export async function resolveDocumentPurgeWithTransparencyProof(
  runtime: ApiServiceRuntime,
  response: DocumentPurgeProofResponse,
  options: TransparencyProofResolutionOptions = {},
): Promise<{
  readonly policyEvidence: ProjectionPolicyEvidenceResponse;
  readonly transparencyProof?: TransparencyProofEnvelope | undefined;
}> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return { policyEvidence: response.policyEvidence };
  }
  const postCommit = options.postCommit ?? false;
  try {
    const rawOrganizationId = Reflect.get(
      response.purgeEvent.event,
      "organizationId",
    );
    if (
      typeof rawOrganizationId !== "string" ||
      rawOrganizationId.length === 0
    ) {
      throw new TransparencyProofServiceError(
        "Document purge event organization id is unavailable for transparency proof",
        409,
      );
    }
    const purgeLeaf: CanonicalTransparencyLeaf = {
      eventHash: response.purgeEvent.eventHash,
      leafKind: "purge_proof",
      objectId: response.documentId,
      objectKind: "document",
      organizationId: rawOrganizationId,
      prevHash: response.documentManifest.manifestHash,
      sourceContainerId: null,
    };
    const { manifestHashes, overflowPolicyRefs, policyRefs } =
      budgetDocumentPurgeLeafRefs(response);

    const [policyLeaves, manifestLeaves] = await Promise.all([
      loadPrincipalPolicyLeaves(runtime.db, policyRefs),
      loadAccessManifestLeavesByHash(runtime.db, manifestHashes),
    ]);
    const [transparencyProof, policyEvidence] = await Promise.all([
      resolveServiceTransparencyProof(
        runtime,
        [purgeLeaf, ...policyLeaves, ...manifestLeaves],
        options,
      ),
      attachOverflowPolicyEvidencePrevStateHashes(
        runtime.db,
        response.policyEvidence,
        overflowPolicyRefs,
      ),
    ]);
    return { policyEvidence, transparencyProof };
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}

/**
 * Collects historical DEK refs across successful document-pull batch items in
 * newest-epoch-first round-robin order so oversized batches (>1,024 DEK
 * bundles across 32 documents) prove every document's newest historical epochs
 * inline first while allowing on-demand `/proofs/inclusion` for older overflow.
 */
function collectPrioritizedPullBatchDekRefs(
  results: readonly DocumentPullBatchResultItem[],
): DocumentContentKeyEpochRef[] {
  const perDocSorted = results.flatMap((item) => {
    if (!("sync" in item) || item.sync.contentKeyBundles.length === 0) {
      return [];
    }
    const sortedEpochs = [
      ...new Set(
        item.sync.contentKeyBundles.map((bundle) => bundle.contentKeyEpoch),
      ),
    ].sort((left, right) => right - left);
    return [{ documentId: item.documentId, sortedEpochs }];
  });
  const maxBundles = perDocSorted.reduce(
    (max, entry) => Math.max(max, entry.sortedEpochs.length),
    0,
  );
  const ordered: DocumentContentKeyEpochRef[] = [];
  for (let rank = 0; rank < maxBundles; rank += 1) {
    for (const entry of perDocSorted) {
      const contentKeyEpoch = entry.sortedEpochs[rank];
      if (contentKeyEpoch !== undefined) {
        ordered.push({ contentKeyEpoch, documentId: entry.documentId });
      }
    }
  }
  return ordered;
}

async function resolveCommittedPullDekKeys(
  runtime: ApiServiceRuntime,
  activeLogId: string,
  allDekRefs: readonly DocumentContentKeyEpochRef[],
): Promise<ReadonlySet<string>> {
  const leaves = await loadDocumentContentKeyBundleLeaves(
    runtime.db,
    allDekRefs,
    { allowMissing: true },
  );
  const prepared: { readonly key: string; readonly leafHash: string }[] = [];
  for (const leaf of leaves) {
    if (leaf.leafKind !== "document_content_key_bundle") continue;
    const prep = await prepareCanonicalTransparencyLeaf(leaf);
    prepared.push({ key: dekRefKey(leaf), leafHash: prep.leafHash });
  }
  if (prepared.length === 0) {
    return new Set();
  }
  const committedHashes = await resolveCommittedLeafHashesOrThrow(
    runtime,
    activeLogId,
    prepared.map((entry) => entry.leafHash),
  );
  return new Set(
    prepared
      .filter((entry) => committedHashes.has(entry.leafHash))
      .map((entry) => entry.key),
  );
}

async function attachOverflowPreviousBundleHashes(
  runtime: ApiServiceRuntime,
  currentResults: readonly DocumentPullBatchResultItem[],
  allDekRefs: readonly DocumentContentKeyEpochRef[],
  provenDekCount: number,
): Promise<DocumentPullBatchResultItem[]> {
  if (allDekRefs.length <= provenDekCount) {
    return [...currentResults];
  }
  const prevHashes = await loadDocumentContentKeyPreviousHashes(
    runtime.db,
    allDekRefs.slice(provenDekCount),
  );
  return currentResults.map((item) => {
    if (!("sync" in item) || item.sync.contentKeyBundles.length === 0) {
      return item;
    }
    return {
      ...item,
      sync: {
        ...item.sync,
        contentKeyBundles: item.sync.contentKeyBundles.map((bundle) => {
          const prev = prevHashes.get(
            dekRefKey({
              contentKeyEpoch: bundle.contentKeyEpoch,
              documentId: item.documentId,
            }),
          );
          return prev === undefined
            ? bundle
            : { ...bundle, previousBundleHash: prev };
        }),
      },
    };
  });
}

function isolateUnprovablePullBatchItems(
  currentResults: readonly DocumentPullBatchResultItem[],
  committedDekKeys: ReadonlySet<string>,
  committedContentHeadHashes: ReadonlySet<string>,
  contentHeadsByUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): {
  readonly isolatedAny: boolean;
  readonly nextResults: DocumentPullBatchResultItem[];
} {
  let isolatedAny = false;
  const nextResults: DocumentPullBatchResultItem[] = currentResults.map(
    (item) => {
      if (!("sync" in item)) return item;
      const allDeksProvable = item.sync.contentKeyBundles.every((bundle) =>
        committedDekKeys.has(
          dekRefKey({
            contentKeyEpoch: bundle.contentKeyEpoch,
            documentId: item.documentId,
          }),
        ),
      );
      const allHeadsProvable = item.sync.updates.every((update) => {
        const leaf = contentHeadsByUpdateId.get(update.id);
        return (
          leaf === undefined ||
          committedContentHeadHashes.has(leaf.writeHeaderHash)
        );
      });
      if (allDeksProvable && allHeadsProvable) return item;
      isolatedAny = true;
      return {
        documentId: item.documentId,
        failure: {
          body: {
            code: DOCUMENT_SYNC_ERROR_CODES.conflict,
            error: TRANSPARENCY_PROOF_UNAVAILABLE_MESSAGE,
          },
          status: 409 as const,
        },
      };
    },
  );
  return { isolatedAny, nextResults };
}

async function resolvePullBatchEnvelopeAttempt(
  runtime: ApiServiceRuntime,
  params: {
    readonly allDekRefs: readonly DocumentContentKeyEpochRef[];
    readonly contentHeadsByUpdateId: ReadonlyMap<
      string,
      DocumentContentHeadLeaf
    >;
    readonly currentResults: readonly DocumentPullBatchResultItem[];
    readonly keptContentHeadLeaves: readonly DocumentContentHeadLeaf[];
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  },
): Promise<QueryDocumentPullsResponse> {
  const budgetedContentHeadLeaves = params.keptContentHeadLeaves.slice(
    0,
    MAX_ENVELOPE_REQUIRED_LEAVES,
  );
  const budgetedDekRefs = params.allDekRefs.slice(
    0,
    Math.max(
      0,
      MAX_ENVELOPE_REQUIRED_LEAVES - budgetedContentHeadLeaves.length,
    ),
  );
  const dekLeaves = await loadDocumentContentKeyBundleLeaves(
    runtime.db,
    budgetedDekRefs,
  );
  const transparencyProof = await resolveServiceTransparencyProof(
    runtime,
    [...dekLeaves, ...budgetedContentHeadLeaves],
    { knownCheckpoints: params.knownCheckpoints },
  );
  const withPrevHashes = await attachOverflowPreviousBundleHashes(
    runtime,
    params.currentResults,
    params.allDekRefs,
    budgetedDekRefs.length,
  );
  const enrichedResults = enrichPullBatchResults(
    withPrevHashes,
    params.contentHeadsByUpdateId,
  );
  return transparencyProof === undefined
    ? { results: enrichedResults }
    : { results: enrichedResults, transparencyProof };
}

/**
 * Attaches a priority-budgeted transparency proof to `POST /documents/pulls/query`
 * with per-item `409` quarantine/race isolation and `{ deferred: true }`
 * backpressure whenever additional documents would exceed the 1,024-leaf
 * envelope cap.
 */
export async function resolveDocumentPullBatchWithIsolation(
  runtime: ApiServiceRuntime,
  input: {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly response: QueryDocumentPullsResponse;
  },
): Promise<QueryDocumentPullsResponse> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null) return input.response;
  const initialUpdateIds = input.response.results.flatMap((item) =>
    "sync" in item ? item.sync.updates.map((update) => update.id) : [],
  );
  const loadedContentHeads = await loadContentHeadsByUpdateIds(
    runtime.db,
    activeLogId,
    initialUpdateIds,
  );
  let currentResults = deferItemsExceedingEnvelopeLeafBudget(
    input.response.results,
    loadedContentHeads.byUpdateId,
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const allDekRefs = collectPrioritizedPullBatchDekRefs(currentResults);
    const keptContentHeadLeaves = collectKeptContentHeadLeaves(
      currentResults,
      loadedContentHeads.byUpdateId,
    );
    if (allDekRefs.length === 0 && keptContentHeadLeaves.length === 0) {
      return { results: currentResults };
    }
    try {
      return await resolvePullBatchEnvelopeAttempt(runtime, {
        allDekRefs,
        contentHeadsByUpdateId: loadedContentHeads.byUpdateId,
        currentResults,
        keptContentHeadLeaves,
        knownCheckpoints: input.knownCheckpoints,
      });
    } catch (error) {
      if (
        attempt > 0 ||
        !(error instanceof TransparencyProofServiceError) ||
        error.status !== 409
      ) {
        throw error;
      }
    }

    const [committedDekKeys, committedContentHeadHashes] = await Promise.all([
      resolveCommittedPullDekKeys(runtime, activeLogId, allDekRefs),
      resolveCommittedContentHeadHashes(
        runtime,
        activeLogId,
        keptContentHeadLeaves,
      ),
    ]);
    const { isolatedAny, nextResults } = isolateUnprovablePullBatchItems(
      currentResults,
      committedDekKeys,
      committedContentHeadHashes,
      loadedContentHeads.byUpdateId,
    );
    if (!isolatedAny) {
      throw new TransparencyProofServiceError(
        "Required transparency leaf is not committed in the signed log frontier",
        409,
      );
    }
    currentResults = nextResults;
  }

  throw new TransparencyProofServiceError(
    "Required transparency leaf is not committed in the signed log frontier",
    409,
  );
}
