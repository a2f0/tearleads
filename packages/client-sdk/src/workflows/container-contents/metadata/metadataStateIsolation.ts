import {
  encodeVersionVector,
  exportAllUpdates,
  exportFullHistorySnapshot,
  importSnapshot,
  importUpdates,
  satisfiesVersionVector,
} from "@tearleads/loro";
import { projectionGeneration } from "../projectionGeneration";
import {
  createContainerMetadataDocument,
  getDefaultContainerName,
  readContainerMetadataValue,
} from "./containerMetadataDocument";
import { resetMetadataQueuedWriteDeferral } from "./metadataQueuedWriteDeferral";
import { metadataSyncSecurityContextMatches } from "./metadataSyncSettlement";
import type { ContainerMetadataState } from "./metadataTypes";
import {
  adoptInstalledMetadataCopy,
  releaseMergedMetadataCopy,
  trackDetachedMetadataCopy,
} from "./metadataWriterPeers";

export interface DetachedContainerMetadataState extends ContainerMetadataState {
  readonly detachedSource: {
    readonly metadataVersion: string;
    /** The live state's `writerProjectionGeneration` when it was detached. */
    readonly writerProjectionGeneration: number;
  };
}

interface DetachedContainerMetadataInstallOptions {
  readonly candidateRecord?: ContainerMetadataState["record"];
  readonly preserveConcurrentMetadataEdit?: boolean;
}

function mergeConcurrentMetadataRecord(
  liveRecord: ContainerMetadataState["record"],
  candidateRecord: ContainerMetadataState["record"],
): ContainerMetadataState["record"] {
  if (metadataSyncSecurityContextMatches(liveRecord, candidateRecord)) {
    return liveRecord;
  }

  // The live document owns the concurrent CRDT frontier, but the candidate
  // owns the newly committed remote identity. Carry only the fields that
  // describe the live CRDT history across that identity boundary.
  return {
    ...candidateRecord,
    metadataUpdates: liveRecord.metadataUpdates,
    snapshotEndVersion: liveRecord.snapshotEndVersion,
    ...(liveRecord.pendingBaseVersion === undefined
      ? {}
      : { pendingBaseVersion: liveRecord.pendingBaseVersion }),
  };
}

/**
 * Gives an asynchronous sync pass its own mutable metadata projection. Durable
 * settlement can then repair or replace the candidate without changing the
 * live store until the caller has rechecked its lifecycle generation.
 */
export async function createDetachedContainerMetadataState(
  metadataState: ContainerMetadataState,
  options: {
    /**
     * The live generation captured when the surrounding operation began, for
     * callers that awaited (a request, a policy warm-up) before detaching.
     */
    readonly writerProjectionGeneration?: number | undefined;
  } = {},
): Promise<DetachedContainerMetadataState> {
  const doc = await createContainerMetadataDocument(metadataState.container.id);
  importSnapshot(doc, exportFullHistorySnapshot(metadataState.doc));
  trackDetachedMetadataCopy(doc, metadataState.doc);
  return {
    ...metadataState,
    container: { ...metadataState.container },
    detachedSource: {
      metadataVersion: encodeVersionVector(metadataState.doc),
      writerProjectionGeneration:
        options.writerProjectionGeneration ??
        projectionGeneration(metadataState),
    },
    doc,
    record: { ...metadataState.record },
  };
}

export function installDetachedContainerMetadataState(
  target: ContainerMetadataState,
  candidate: DetachedContainerMetadataState,
  options: DetachedContainerMetadataInstallOptions = {},
): void {
  const candidateRecord = options.candidateRecord ?? candidate.record;
  const liveMetadataVersion = encodeVersionVector(target.doc);
  const candidateMetadataVersion = encodeVersionVector(candidate.doc);
  const liveRecord = target.record;
  const livePullContinuation = target.pullContinuation;
  const preserveConcurrentLiveMetadata =
    options.preserveConcurrentMetadataEdit === true &&
    liveMetadataVersion !== candidate.detachedSource.metadataVersion &&
    !satisfiesVersionVector(candidateMetadataVersion, liveMetadataVersion);
  const installedRecord = preserveConcurrentLiveMetadata
    ? mergeConcurrentMetadataRecord(liveRecord, candidateRecord)
    : candidateRecord;

  if (preserveConcurrentLiveMetadata) {
    importUpdates(target.doc, [exportAllUpdates(candidate.doc)]);
    releaseMergedMetadataCopy(candidate.doc);
    const metadata = readContainerMetadataValue(
      target.doc,
      getDefaultContainerName(candidate.container.parentId),
    );
    target.container = {
      ...candidate.container,
      icon: metadata.icon,
      name: metadata.name,
    };
  } else {
    adoptInstalledMetadataCopy(candidate.doc, target.doc);
    target.container = candidate.container;
    target.doc = candidate.doc;
  }
  // A hint invalidated the live projections while this candidate was out;
  // its copy may cite a pre-hint manifest, so the live slot stays as the hint
  // left it and the next metadata write fetches a fresh projection.
  if (
    projectionGeneration(target) ===
    candidate.detachedSource.writerProjectionGeneration
  )
    target.metadataWriterProjection = candidate.metadataWriterProjection;
  target.pullContinuation = preserveConcurrentLiveMetadata
    ? metadataSyncSecurityContextMatches(liveRecord, candidateRecord)
      ? livePullContinuation
      : (candidateRecord.pullContinuation ?? null)
    : (candidateRecord.pullContinuation ?? null);
  // Deferral state is keyed on the live state, so the detached pass's own
  // reset never reached it: a new identity starts over here.
  if (liveRecord.documentId !== installedRecord.documentId) {
    resetMetadataQueuedWriteDeferral(target);
  }
  target.record = installedRecord;
  target.rekeyOnlyPassCount = candidate.rekeyOnlyPassCount;
}
