import { listArtifactBound } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { outcomeValue } from "../core/coreKeying";
import type {
  ContainerAccessManifest,
  ContainerAccessManifestState,
} from "./containerAccessTypes";
import { manifestFromDerived } from "./containerAccessWire";

/** The bound of a state, whose lists of grants and heads no limit caps. */
export const STATE_BOUND = listArtifactBound("container access manifest state");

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
