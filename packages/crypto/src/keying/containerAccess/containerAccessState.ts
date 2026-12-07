import { listArtifactBound } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex, recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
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

/** The hash a container access manifest commits to as its `grantRoot`. */
export async function computeContainerDirectGrantRoot(
  grants: readonly ContainerDirectGrant[],
): Promise<string> {
  const { outcome } = containerKeyingClient.containerAccessPartHash({
    part: {
      case: "directGrants",
      value: encodeArtifactJson(grants, GRANTS_BOUND),
    },
  });
  return digestHex(outcome);
}

/** The hash a container access manifest commits to as its `keyTargetHash`. */
export async function computeContainerAccessKeyTargetHash(
  keyState: ContainerAccessKeyState,
): Promise<string> {
  const { outcome } = containerKeyingClient.containerAccessPartHash({
    part: {
      case: "keyState",
      value: encodeArtifactJson(keyState, KEY_STATE_BOUND),
    },
  });
  return digestHex(outcome);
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
  return outcome.case === "value"
    ? manifestFromDerived(outcome.value)
    : throwCoreRefusal(outcome.value);
}
