import {
  crossingLength,
  encodeIfItFits,
  listArtifactBound,
  required,
} from "../access/accessWire";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalPolicyDirectoryEvidence } from "../principalPolicy/principalPolicyCrossingLookup";
import {
  type ContainerMembershipQuestion,
  type ContainerPathEvidenceEntry,
  resolveContainerPathEntryMembers,
} from "./containerAccessEvidence";
import type { ContainerAccessLevel } from "./containerAccessTypes";

/*
 * A container path through `@tearleads/core`: what the path's evidence
 * (`containerPathEvidence`) allows a user, as the core's path rules decide
 * it. The synchronous path helpers of this package do not call this: one
 * crossing costs many times what they do, so they keep their TypeScript,
 * which a property test holds to these answers. This is how a verification
 * shortens a path too long to cross with it, and what that test asks.
 */

/** The bound of a path's evidence, whose containers and grants no limit caps. */
export const PATH_BOUND = listArtifactBound("container path");
const USER_BOUND = recordArtifactBound("container path user");
const MAX_PATH_REQUEST_LENGTH = 2 * MAX_KEYING_ARTIFACT_JSON_LENGTH;

/** What the core answers about a path. */
interface ContainerPathAccess {
  /** The most the path allows the user: a level as its grant holds it, or null. */
  readonly level: unknown;
  /** The same for each container of the path, by its own grants. */
  readonly containerLevels: readonly unknown[];
}

/**
 * What `path` allows `userId`, as the core decides it. With `label`, the path
 * is first held to start at a root, stay in one organization, and be
 * contiguous; with `minimumAccessLevel` too, it must allow the user at least
 * that. Throws the core's refusal.
 */
export function resolveContainerPathAccessInCore(input: {
  readonly path: readonly ContainerPathEvidenceEntry[];
  readonly userId: unknown;
  readonly label?: string | undefined;
  readonly minimumAccessLevel?: ContainerAccessLevel | undefined;
  readonly principalPolicies?: ArtifactJson | undefined;
}): ContainerPathAccess {
  const { outcome } = containerKeyingClient.resolveContainerPathAccess({
    path: encodeArtifactJson(input.path, PATH_BOUND),
    userId: encodeArtifactJson(input.userId, USER_BOUND),
    label: input.label,
    minimumAccessLevel: input.minimumAccessLevel,
    principalPolicies: input.principalPolicies,
  });
  const access =
    outcome.case === "value" ? outcome.value : throwCoreRefusal(outcome.value);
  const parse = (level: string): unknown => JSON.parse(level);
  return {
    level: parse(access.level),
    containerLevels: access.containerLevels.map(parse),
  };
}

/**
 * `items` as the consecutive parts that each cross in one call: all of them
 * if `crosses` says they fit every bound of an artifact, and otherwise
 * halves, split again until each does. One item that alone does not fit is a
 * part of its own, for its caller's bound to refuse.
 */
export function partsThatCross<Item>(
  items: readonly Item[],
  crosses: (part: readonly Item[]) => boolean,
): (readonly Item[])[] {
  if (items.length <= 1 || crosses(items)) {
    return [items];
  }
  const middle = Math.ceil(items.length / 2);
  return [
    ...partsThatCross(items.slice(0, middle), crosses),
    ...partsThatCross(items.slice(middle), crosses),
  ];
}

/**
 * `path` with each container's grants and cited principals replaced by what
 * the core answers those grants allow `question.userId`. The core reads that
 * answer where it would have read the grants, so a path too long to cross
 * with a verification crosses as its containers and one level each.
 */
export function answerContainerPathGrants(
  path: readonly ContainerPathEvidenceEntry[],
  question: ContainerMembershipQuestion,
): ContainerPathEvidenceEntry[] {
  const directory = principalPolicyDirectoryEvidence(
    question.principalPolicies,
    question.membershipAt,
  );
  const encodedPolicies =
    directory === undefined ? undefined : encodeIfItFits(directory);
  const userArtifact = encodeArtifactJson(question.userId, USER_BOUND);
  const policiesSize = encodedPolicies ? crossingLength(encodedPolicies) : 0;
  const userSize = crossingLength(userArtifact);
  const useStreamedPolicies =
    directory !== undefined && encodedPolicies === null;
  const resolvedPath = useStreamedPolicies
    ? resolveContainerPathEntryMembers(path, question)
    : path;
  const inlinePolicies = useStreamedPolicies
    ? undefined
    : (encodedPolicies ?? undefined);

  const parts = partsThatCross(resolvedPath, (part) => {
    const encodedPart = encodeIfItFits(part);
    if (!encodedPart) return false;
    return (
      crossingLength(encodedPart) +
        userSize +
        (inlinePolicies ? policiesSize : 0) <=
      MAX_PATH_REQUEST_LENGTH
    );
  });
  return parts.flatMap((part) => {
    const encodedPart = encodeIfItFits(part);
    let callPath: readonly ContainerPathEvidenceEntry[] = part;
    let callPolicies: ArtifactJson | undefined = inlinePolicies;
    if (
      inlinePolicies &&
      (!encodedPart ||
        crossingLength(encodedPart) + userSize + policiesSize >
          MAX_PATH_REQUEST_LENGTH)
    ) {
      callPath = resolveContainerPathEntryMembers(part, question);
      callPolicies = undefined;
    }
    const { containerLevels } = resolveContainerPathAccessInCore({
      path: callPath,
      userId: question.userId,
      principalPolicies: callPolicies,
    });
    return part.map(({ manifestHash, state }, index) => {
      const { directGrants: _, ...where } = state;
      // `undefined` is no answer; the core's is a level or null.
      const level: unknown = required(containerLevels[index]);
      return {
        ...(manifestHash !== undefined && { manifestHash }),
        state: where,
        level,
      };
    });
  });
}
