import { listArtifactBound } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { ok, toVerificationResult } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { containerParentEdgeEvidence } from "./containerAccessEvidence";
import type {
  VerifiedContainerParentEdge,
  VerifyContainerParentEdgeInput,
} from "./containerAccessTypes";
import { makeVerifiedContainerParentEdge } from "./containerAccessTypes";

const EDGE_BOUND = listArtifactBound("container parent edge history");

/**
 * Holds the edge from a container to its parent, as `@tearleads/core` decides
 * it in one call: the container cites a manifest its parent has had.
 */
export function verifyContainerParentEdge(
  input: VerifyContainerParentEdgeInput,
): KeyingVerificationResult<VerifiedContainerParentEdge> {
  try {
    const { outcome } = containerKeyingClient.verifyContainerParentEdge({
      edge: encodeArtifactJson(containerParentEdgeEvidence(input), EDGE_BOUND),
    });
    if (outcome.case !== "value") {
      return throwCoreRefusal(outcome.value);
    }
    const { child } = input;
    const { parentContainerId, parentManifestHash } = child.state;
    if (!parentContainerId || !parentManifestHash) {
      throw new Error(
        "@tearleads/core held a parent edge of a container that cites no parent",
      );
    }
    return ok(
      makeVerifiedContainerParentEdge({
        childContainerId: child.state.containerId,
        childManifestHash: child.manifestHash,
        parentContainerId,
        parentManifestHash,
      }),
    );
  } catch (error) {
    return toVerificationResult(error);
  }
}
