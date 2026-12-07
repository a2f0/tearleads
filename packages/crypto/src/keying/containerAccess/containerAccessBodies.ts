import { listArtifactBound } from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { throwCoreRefusal } from "../core/coreRefusal";
import type { ContainerAccessEventBody } from "./containerAccessTypes";
import { bodyFromValue } from "./containerAccessWire";

/** The bound of a body, whose lists of grants and heads no limit caps. */
export const BODY_BOUND = listArtifactBound("container access event body");

/**
 * What a container access event says it does, as `@tearleads/core`
 * normalizes its body, in one call.
 */
export function normalizeContainerAccessEventBody(
  value: KeyingCanonicalJson,
): ContainerAccessEventBody {
  const { outcome } = containerKeyingClient.normalizeContainerAccessEventBody({
    body: encodeArtifactJson(value, BODY_BOUND),
  });
  return outcome.case === "value"
    ? bodyFromValue(outcome.value)
    : throwCoreRefusal(outcome.value);
}
