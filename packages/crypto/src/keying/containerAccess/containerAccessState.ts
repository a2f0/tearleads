import { listArtifactBound } from "../access/accessWire";
import {
  encodeArtifactJson,
  type KeyingArtifactBound,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import {
  digestHex,
  outcomeValue,
  recordArtifactBound,
} from "../core/coreKeying";
import type {
  ContainerAccessKeyState,
  ContainerAccessManifest,
  ContainerAccessManifestState,
  ContainerAccessMetadata,
  ContainerAccessStructural,
  ContainerDirectGrant,
} from "./containerAccessTypes";
import { manifestFromDerived } from "./containerAccessWire";

const STRUCTURAL_BOUND = recordArtifactBound(
  "container access structural state",
);
const KEY_STATE_BOUND = recordArtifactBound("container access key state");
const GRANTS_BOUND = listArtifactBound("container direct grants");
/** The bound of a state, whose lists of grants and heads no limit caps. */
export const STATE_BOUND = listArtifactBound("container access manifest state");

/**
 * The hash a container access manifest commits to as its `structuralHash`:
 * the state is normalized and hashed by `@tearleads/core`, in one call.
 */
export async function computeContainerAccessStructuralHash(
  structural: ContainerAccessStructural & ContainerAccessMetadata,
): Promise<string> {
  const { outcome } = containerKeyingClient.containerAccessStructuralHash({
    structural: encodeArtifactJson(structural, STRUCTURAL_BOUND),
  });
  return digestHex(outcome);
}

function partHash(
  part: "directGrants" | "keyState",
  value: unknown,
  bound: KeyingArtifactBound,
): string {
  const { outcome } = containerKeyingClient.containerAccessPartHash({
    part: { case: part, value: encodeArtifactJson(value, bound) },
  });
  return digestHex(outcome);
}

/** The hash a container access manifest commits to as its `grantRoot`. */
export async function computeContainerDirectGrantRoot(
  grants: readonly ContainerDirectGrant[],
): Promise<string> {
  return partHash("directGrants", grants, GRANTS_BOUND);
}

/** The hash a container access manifest commits to as its `keyTargetHash`. */
export async function computeContainerAccessKeyTargetHash(
  keyState: ContainerAccessKeyState,
): Promise<string> {
  return partHash("keyState", keyState, KEY_STATE_BOUND);
}

/**
 * The access manifest a container's state commits to: the state is
 * normalized and its three hashes taken by `@tearleads/core`, in one call.
 */
export async function deriveContainerAccessManifest(
  state: ContainerAccessManifestState,
): Promise<ContainerAccessManifest> {
  const { outcome } = containerKeyingClient.deriveContainerAccessManifest({
    state: encodeArtifactJson(state, STATE_BOUND),
  });
  return manifestFromDerived(outcomeValue(outcome));
}
