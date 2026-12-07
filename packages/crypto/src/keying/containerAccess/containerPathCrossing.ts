import { listArtifactBound, required } from "../access/accessWire";
import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import type { ContainerPathEvidenceEntry } from "./containerAccessEvidence";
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
}): ContainerPathAccess {
  const { outcome } = containerKeyingClient.resolveContainerPathAccess({
    path: encodeArtifactJson(input.path, PATH_BOUND),
    userId: encodeArtifactJson(input.userId, USER_BOUND),
    label: input.label,
    minimumAccessLevel: input.minimumAccessLevel,
  });
  const access =
    outcome.case === "value" ? outcome.value : throwCoreRefusal(outcome.value);
  const parse = (level: string): unknown => JSON.parse(level);
  return {
    level: parse(access.level),
    containerLevels: access.containerLevels.map(parse),
  };
}

/** How much of a path crosses in one call that answers for its containers. */
const MAX_PART_LENGTH = MAX_KEYING_ARTIFACT_JSON_LENGTH / 2;

/**
 * `path` with each container's grants and cited principals replaced by what
 * the core answers those grants allow `userId`. The core reads that answer
 * where it would have read the grants, so a path too long to cross with a
 * verification crosses as its containers and one level each.
 */
export function answerContainerPathGrants(
  path: readonly ContainerPathEvidenceEntry[],
  userId: unknown,
): ContainerPathEvidenceEntry[] {
  const answered: ContainerPathEvidenceEntry[] = [];
  let part: ContainerPathEvidenceEntry[] = [];
  let length = 0;
  const flush = () => {
    if (part.length === 0) return;
    const { containerLevels } = resolveContainerPathAccessInCore({
      path: part,
      userId,
    });
    for (const [index, { manifestHash, state }] of part.entries()) {
      const { directGrants: _, ...where } = state;
      // `undefined` is no answer; the core's is a level or null.
      const level: unknown = required(containerLevels[index]);
      answered.push({ manifestHash, state: where, level });
    }
    part = [];
    length = 0;
  };
  for (const entry of path) {
    const entryLength = JSON.stringify(entry)?.length ?? 0;
    if (length + entryLength > MAX_PART_LENGTH) flush();
    part.push(entry);
    length += entryLength;
  }
  flush();
  return answered;
}
