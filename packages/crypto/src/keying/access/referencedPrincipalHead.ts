import type { ArtifactJson } from "../core/artifactJson";
import { encodeArtifactJson } from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { compareCanonicalStrings } from "../core/shared";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import { encodeIfItFits, principalHeadFromValue } from "./accessWire";

const HEAD_BOUND = recordArtifactBound("referenced principal head");

/** The head `value` holds, as `@tearleads/core` normalizes one. */
export function normalizeReferencedPrincipalHead(
  value: unknown,
): ReferencedPrincipalHead {
  const { outcome } = containerKeyingClient.normalizeReferencedPrincipalHead({
    head: encodeArtifactJson(value, HEAD_BOUND),
  });
  return outcome.case === "value"
    ? principalHeadFromValue(outcome.value)
    : throwCoreRefusal(outcome.value);
}

export function referencedPrincipalKey(
  principal: ReferencedPrincipalHead,
): string {
  return `${principal.principalType}:${principal.principalId}`;
}

/**
 * `values` as the artifacts they cross as: one, or, for a list too long to
 * cross whole, consecutive parts of it. A head that alone is too long is
 * refused as a head.
 */
function headListParts(values: readonly unknown[]): ArtifactJson[] {
  const whole = encodeIfItFits(values);
  if (whole) {
    return [whole];
  }
  if (values.length <= 1) {
    return [encodeArtifactJson(values, HEAD_BOUND)];
  }
  const middle = Math.ceil(values.length / 2);
  return [
    ...headListParts(values.slice(0, middle)),
    ...headListParts(values.slice(middle)),
  ];
}

/** One part's heads as the core normalizes and orders them. */
function normalizePart(
  heads: ArtifactJson,
  after?: ReferencedPrincipalHead,
): ReferencedPrincipalHead[] {
  const { outcome } = containerKeyingClient.normalizeReferencedPrincipalHeads({
    heads,
    ...(after && {
      after: {
        principalType: after.principalType,
        principalId: after.principalId,
      },
    }),
  });
  return outcome.case === "value"
    ? outcome.value.heads.map(principalHeadFromValue)
    : throwCoreRefusal(outcome.value);
}

/**
 * Every head of `values`, in the canonical order of their keys, as
 * `@tearleads/core` normalizes them: in one call for a list that crosses
 * whole.
 *
 * A longer list crosses twice in parts. First as it is given, so that a head
 * that is not one is refused in the list's order. Then in canonical order,
 * each part with the head before it, so that the core holds the whole list
 * to that order and refuses a principal cited twice wherever the two are.
 * This function only proposes the order; the core answers with it.
 */
export function normalizeReferencedPrincipalHeads(
  values: readonly unknown[],
): ReferencedPrincipalHead[] {
  // Nothing to normalize is nothing to send.
  if (Array.isArray(values) && values.length === 0) {
    return [];
  }
  const parts = headListParts(values);
  const [whole] = parts;
  if (whole && parts.length === 1) {
    return normalizePart(whole);
  }
  const proposed = parts
    .flatMap((part) => normalizePart(part))
    .sort((left, right) =>
      compareCanonicalStrings(
        referencedPrincipalKey(left),
        referencedPrincipalKey(right),
      ),
    );
  const ordered: ReferencedPrincipalHead[] = [];
  for (const part of headListParts(proposed)) {
    ordered.push(...normalizePart(part, ordered.at(-1)));
  }
  return ordered;
}
