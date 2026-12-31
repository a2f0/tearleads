import type {
  AccessManifestBundleWireResponse,
  ServedAccessManifestBundleWireResponse,
} from "../../util";
import type { ProjectionPolicyEvidenceResponse } from "../projectionPolicyEvidence";
import {
  type HeldDirectoryUsed,
  omittedIntersection,
  withHeldCitations,
} from "../writerProjectionHeldCitations";
import type {
  ContainerDeletionProofWire,
  ContainerWriterProjectionBatchFailure,
} from "../writerProjectionQuery";

interface DeletionEvidence<Manifest> {
  readonly body: unknown;
  readonly containerManifestHistory: readonly Manifest[];
  readonly event: Record<string, unknown>;
  readonly organizationId: string;
  readonly path: readonly Manifest[];
}

/** The signed event that deleted a container, with what proves it. */
export type ContainerDeletionProof =
  DeletionEvidence<AccessManifestBundleWireResponse>;

export interface DecodedContainerDeletionProof extends ContainerDeletionProof {
  readonly policyEvidence: ProjectionPolicyEvidenceResponse;
}

/** A container that a batch does not serve, and why. */
export interface FailedContainerBatchItem<Proof> {
  readonly containerId: string;
  readonly deletion?: Proof | undefined;
  readonly failure: ContainerWriterProjectionBatchFailure;
}

function mapManifests<From, To>(
  { containerManifestHistory, path, ...proof }: DeletionEvidence<From>,
  map: (manifest: From) => To,
) {
  return {
    ...proof,
    containerManifestHistory: containerManifestHistory.map((item) => map(item)),
    path: path.map((item) => map(item)),
  };
}

export function encodeFailedContainerItem(
  { deletion, ...failed }: FailedContainerBatchItem<ContainerDeletionProof>,
  cite: (bundle: AccessManifestBundleWireResponse) => string,
): FailedContainerBatchItem<ContainerDeletionProofWire> {
  return deletion
    ? { ...failed, deletion: mapManifests(deletion, cite) }
    : failed;
}

/**
 * Null if the proof comes without its organization's policy evidence. The proof
 * answers for what it took from the caller, as a served projection does.
 */
export function decodeFailedContainerItem(
  { deletion, ...failed }: FailedContainerBatchItem<ContainerDeletionProofWire>,
  batch: {
    readonly evidenceMap: ReadonlyMap<
      string,
      {
        readonly decoded: ProjectionPolicyEvidenceResponse;
        readonly usedDirectories: readonly HeldDirectoryUsed[];
      }
    >;
    readonly held: ReadonlyMap<string, ServedAccessManifestBundleWireResponse>;
    readonly omittedSet: ReadonlySet<string>;
    readonly resolve: (hash: string) => AccessManifestBundleWireResponse;
  },
): FailedContainerBatchItem<DecodedContainerDeletionProof> | null {
  if (!deletion) return failed;
  const evidence = batch.evidenceMap.get(deletion.organizationId);
  if (!evidence) return null;
  return {
    ...failed,
    deletion: withHeldCitations(
      {
        ...mapManifests(deletion, batch.resolve),
        policyEvidence: structuredClone(evidence.decoded),
      },
      omittedIntersection(batch.omittedSet, [
        ...deletion.path,
        ...deletion.containerManifestHistory,
      ]),
      batch.held,
      new Map(),
      evidence.usedDirectories,
    ),
  };
}
