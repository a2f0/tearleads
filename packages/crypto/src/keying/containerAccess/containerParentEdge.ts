import { encodeIfItFits, listArtifactBound } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import { ok, toVerificationResult } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  containerParentEdgeChild,
  containerParentHistoryEvidence,
} from "./containerAccessEvidence";
import type {
  VerifiedContainerParentEdge,
  VerifyContainerParentEdgeInput,
} from "./containerAccessTypes";
import { makeVerifiedContainerParentEdge } from "./containerAccessTypes";
import { partsThatCross } from "./containerPathCrossing";

const EDGE_BOUND = listArtifactBound("container parent edge");

/**
 * Holds a child to its parent's history, as `@tearleads/core` decides it. A
 * history that fits crosses in one call. A longer one crosses in consecutive
 * parts: the core refuses a manifest of another container in whichever part
 * holds it, says after each part whether the cited manifest has been met,
 * and holds the edge only on the last.
 */
function holdParentEdge(input: VerifyContainerParentEdgeInput): void {
  const child = containerParentEdgeChild(input);
  const edgeOf = (parentHistory: readonly unknown[]) => ({
    child,
    parentHistory,
  });
  const parts = partsThatCross(
    containerParentHistoryEvidence(input),
    (part) => encodeIfItFits(edgeOf(part)) !== null,
  );
  let citedBefore: boolean | undefined;
  for (const [index, part] of parts.entries()) {
    const more = index < parts.length - 1;
    const { outcome } = containerKeyingClient.verifyContainerParentEdge({
      edge: encodeArtifactJson(edgeOf(part), EDGE_BOUND),
      more,
      citedBefore,
    });
    if (outcome.case === "refusal" || outcome.case === undefined) {
      throwCoreRefusal(outcome.value);
    }
    // Only the last part may hold the edge, and only an earlier one may
    // leave it pending. Any other answer is a fault, never an acceptance.
    if (outcome.case === "citedPending" && more) {
      citedBefore = outcome.value;
      continue;
    }
    if (outcome.case === "value" && !more) {
      return;
    }
    throw new Error("@tearleads/core did not say how a parent edge stands");
  }
  throw new Error("@tearleads/core was asked about no parent history");
}

/** Holds the edge from a container to a manifest its parent has had. */
export function verifyContainerParentEdge(
  input: VerifyContainerParentEdgeInput,
): KeyingVerificationResult<VerifiedContainerParentEdge> {
  try {
    holdParentEdge(input);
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
