import type { DiscoveredDocumentInput } from "../../../data/documents/documentSummary";
import type {
  DiscoveredDocumentCandidate,
  DocumentDiscoveryEvidenceRepository,
} from "../../../data/persistence/documents/documentDiscoveryEvidencePersistence";
import type {
  DocumentHeadLinkSetLoader,
  LocalDocumentAccessEpochLoader,
  VerifiedDocumentHeadLinkSet,
} from "../tombstones/documentTombstoneEvidence";
import {
  HEAD_LINK_SET_LOAD_CONCURRENCY,
  HEAD_LINK_SET_LOADS_PER_RUN,
} from "../tombstones/documentTombstoneEvidence";
import { groupPendingDocumentDiscoveries } from "./documentDiscoveryCandidates";
import type { DiscoverContainerDocumentsOptions } from "./documentDiscoveryTypes";
import { documentHeadMatchesOrganization } from "./documentHeadScope";

// A same-epoch head can predate a link addition. Only the named head or
// terminal signed purge evidence can settle a candidate without a retry.
function unlistedHeadVerdict(
  head: VerifiedDocumentHeadLinkSet,
  input: DiscoveredDocumentCandidate,
): null | "unavailable" {
  return head.accessEpoch > input.accessEpoch ||
    head.accessStateHash === input.accessStateHash ||
    (!head.accessStateHash && head.accessEpoch === Number.MAX_SAFE_INTEGER)
    ? null
    : "unavailable";
}

async function readDiscoveryHead(
  input: DiscoveredDocumentCandidate,
  loadHead: DocumentHeadLinkSetLoader,
  store: DocumentDiscoveryEvidenceRepository,
  localEpoch: number,
  requiresCurrentHead: boolean,
) {
  const cached = requiresCurrentHead
    ? null
    : await store.loadHead(input.documentId, input.accessStateHash);
  const minimumEpoch = Math.max(localEpoch, input.accessEpoch);
  const usableCached =
    cached && cached.accessEpoch >= minimumEpoch ? cached : null;
  return (
    usableCached ??
    (await loadHead(
      input.documentId,
      !requiresCurrentHead && input.accessEpoch >= localEpoch
        ? (input.accessStateHash ?? undefined)
        : undefined,
    ))
  );
}

async function verifyInput(
  input: DiscoveredDocumentCandidate,
  loadHead: DocumentHeadLinkSetLoader,
  loadLocalEpoch: LocalDocumentAccessEpochLoader,
  store: DocumentDiscoveryEvidenceRepository,
  generation: number,
  organizationId: string | undefined,
  requiresCurrentHead: boolean,
): Promise<DiscoveredDocumentInput | null | "unavailable"> {
  const localEpoch = await loadLocalEpoch(input.documentId).catch(
    () => Number.MAX_SAFE_INTEGER,
  );
  const head = await readDiscoveryHead(
    input,
    loadHead,
    store,
    localEpoch,
    requiresCurrentHead,
  );
  if (head === "not-found") return null;
  if (!head || head.accessEpoch < Math.max(localEpoch, input.accessEpoch))
    return "unavailable";
  if (!documentHeadMatchesOrganization(head, organizationId))
    return "unavailable";
  // A stale first lane must not hide a document present in another listed lane.
  const containerId = input.listedContainerIds.find((id) =>
    head.linkedContainerIds.includes(id),
  );
  if (!containerId) return unlistedHeadVerdict(head, input);
  if (!head.accessStateHash) return "unavailable";
  if (!(await store.saveHead(input.documentId, head, generation)))
    return "unavailable";
  const {
    listedContainerIds: _listedContainerIds,
    requiresCurrentHead: _requiresCurrentHead,
    ...document
  } = input;
  return {
    ...document,
    containerId,
    accessEpoch: head.accessEpoch,
    accessStateHash: head.accessStateHash,
    linkedContainerIds: head.linkedContainerIds,
  };
}

/**
 * Persist untrusted candidates before advancing listing watermarks. Each pass
 * checks a bounded batch; unavailable heads back off independently while verified
 * siblings and tombstones still settle. Acknowledgement follows local apply so
 * a crash cannot lose a candidate behind an already advanced listing watermark.
 */
export function createDiscoveredDocumentVerifier(
  organizationId: string | undefined,
  loadHead: DocumentHeadLinkSetLoader,
  loadLocalEpoch: LocalDocumentAccessEpochLoader,
  store: DocumentDiscoveryEvidenceRepository,
  onPendingDiscovery?: ((delayMs: number) => void) | undefined,
): DiscoverContainerDocumentsOptions["verifyDiscoveredDocuments"] {
  return async (
    inputs,
    containerIds,
    generation,
    tombstones,
    conflictingDocumentIds,
  ) => {
    const isCurrent = () => store.isCurrent(generation);
    const lanes = new Set(containerIds);
    const removed = (tombstones ?? []).filter((row) =>
      lanes.has(row.containerId),
    );
    if (
      !(await store.stage(inputs, generation, removed, conflictingDocumentIds))
    )
      return { inputs: [], isCurrent, commit: async () => true };
    const candidates = groupPendingDocumentDiscoveries(
      await store.pending(containerIds, HEAD_LINK_SET_LOADS_PER_RUN),
    );
    const verified = new Map<string, DiscoveredDocumentInput>();
    const settled: DiscoveredDocumentCandidate[] = [];
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        const group = candidates[next++];
        if (!group) break;
        const { input, rows } = group;
        const result = await verifyInput(
          input,
          loadHead,
          loadLocalEpoch,
          store,
          generation,
          organizationId,
          rows.some((row) => row.requiresCurrentHead === true),
        );
        if (result === "unavailable") {
          await Promise.all(rows.map((row) => store.defer(row, generation)));
          continue;
        }
        if (result) verified.set(result.documentId, result);
        settled.push(...rows);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(HEAD_LINK_SET_LOAD_CONCURRENCY, candidates.length) },
        worker,
      ),
    );
    return {
      inputs: [...verified.values()],
      isCurrent,
      commit: async (deferredDocumentIds) => {
        const applied = settled.filter(
          (row) => !deferredDocumentIds?.has(row.documentId),
        );
        // Acknowledging a deferred document's listing would let the lane's
        // watermark pass it for good: nothing lists the document again
        // unless it changes, and the record its pending create adopts would
        // stay where that create put it. A create that settled since the
        // apply leaves the listing due instead.
        await Promise.all(
          settled
            .filter((row) => deferredDocumentIds?.has(row.documentId))
            .map((row) => store.defer(row, generation, true)),
        );
        await store.acknowledge(applied, generation);
        const retryDelay = await store.retryDelay(containerIds);
        if (retryDelay !== null) onPendingDiscovery?.(retryDelay);
        return retryDelay === null;
      },
    };
  };
}
