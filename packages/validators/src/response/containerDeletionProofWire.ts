import type { AccessManifestBundleWireResponse } from "../util";
import type { ProjectionPolicyEvidenceResponse } from "./projectionPolicyEvidence";
import type {
  ContainerDeletionProofWire,
  ContainerWriterProjectionBatchFailure,
} from "./writerProjectionQuery";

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

/** Null if the proof comes without its organization's policy evidence. */
export function decodeFailedContainerItem(
  { deletion, ...failed }: FailedContainerBatchItem<ContainerDeletionProofWire>,
  resolve: (hash: string) => AccessManifestBundleWireResponse,
  evidenceOf: (
    organizationId: string,
  ) => ProjectionPolicyEvidenceResponse | undefined,
): FailedContainerBatchItem<DecodedContainerDeletionProof> | null {
  if (!deletion) return failed;
  const evidence = evidenceOf(deletion.organizationId);
  if (!evidence) return null;
  return {
    ...failed,
    deletion: {
      ...mapManifests(deletion, resolve),
      policyEvidence: structuredClone(evidence),
    },
  };
}
