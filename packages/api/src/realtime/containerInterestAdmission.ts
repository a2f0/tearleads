import { MAX_WS_INTEREST_CONTAINER_IDS } from "@tearleads/validators/realtime";
import {
  MAX_PATH_CONTAINERS_PER_AUTHORIZATION,
  type VerifiedContainerInterest,
} from "./containerInterestTypes";
import type { AppliedInterest } from "./wsRouting";

type InterestKind = Exclude<AppliedInterest, null>["kind"];
const MAX_INSTALLED_CONTAINER_IDS = MAX_WS_INTEREST_CONTAINER_IDS;

/**
 * Admit declared subtree roots in order up to the per-socket installed cap
 * (`MAX_INSTALLED_CONTAINER_IDS`) and cumulative ancestor-path budget
 * (`MAX_PATH_CONTAINERS_PER_AUTHORIZATION`). Existing holds keep their slots
 * when re-added so refreshes succeed while excess new roots are refused
 * (omitted from authorization and ack).
 */
export function admitDeclarationIds(
  kind: InterestKind,
  ids: readonly string[],
  heldProofs: readonly VerifiedContainerInterest[],
): string[] {
  if (kind === "remove") return [...ids];
  if (kind === "replace") return ids.slice(0, MAX_INSTALLED_CONTAINER_IDS);
  const held = new Set(heldProofs.map((proof) => proof.containerId));
  let usedByAllHeldPaths = 0;
  for (const proof of heldProofs) {
    usedByAllHeldPaths += proof.pathContainerIds.length;
  }
  const remainingPathSlots = Math.max(
    0,
    MAX_PATH_CONTAINERS_PER_AUTHORIZATION - usedByAllHeldPaths,
  );
  let remainingNewSlots = Math.min(
    Math.max(0, MAX_INSTALLED_CONTAINER_IDS - held.size),
    remainingPathSlots,
  );
  const admitted: string[] = [];
  for (const id of ids) {
    if (held.has(id)) {
      admitted.push(id);
      continue;
    }
    if (remainingNewSlots <= 0) continue;
    remainingNewSlots--;
    admitted.push(id);
  }
  return admitted;
}

/**
 * Bound cumulative installed ancestor-path slots per socket to
 * `MAX_PATH_CONTAINERS_PER_AUTHORIZATION` so incremental `add` frames cannot
 * accumulate more path containers than a single `revalidate()` pass can verify.
 * On `add`, refreshed proofs for already-held roots are admitted before new
 * roots so a new root cannot displace an existing subscription. If a held
 * root's own refreshed path grew past the budget and had to be dropped, the
 * caller sends `resync_required` for it.
 */
export function admitProofsWithinPathBudget(
  kind: InterestKind,
  appliedIds: readonly string[],
  proofs: readonly VerifiedContainerInterest[],
  heldProofs: readonly VerifiedContainerInterest[],
): VerifiedContainerInterest[] {
  if (kind === "remove") return [];
  let usedPathContainers = 0;
  const previouslyHeldIds = new Set(
    heldProofs.map((proof) => proof.containerId),
  );
  if (kind === "add") {
    const replaced = new Set(appliedIds);
    for (const proof of heldProofs) {
      if (!replaced.has(proof.containerId)) {
        usedPathContainers += proof.pathContainerIds.length;
      }
    }
  }
  const ordered =
    kind === "add"
      ? [
          ...proofs.filter((proof) => previouslyHeldIds.has(proof.containerId)),
          ...proofs.filter(
            (proof) => !previouslyHeldIds.has(proof.containerId),
          ),
        ]
      : proofs;
  const admitted: VerifiedContainerInterest[] = [];
  for (const proof of ordered) {
    const cost = proof.pathContainerIds.length;
    if (usedPathContainers + cost > MAX_PATH_CONTAINERS_PER_AUTHORIZATION) {
      continue;
    }
    usedPathContainers += cost;
    admitted.push(proof);
  }
  return admitted;
}

export function droppedHeldIdsOnAdd(
  previousHeld: readonly VerifiedContainerInterest[],
  proofs: readonly VerifiedContainerInterest[],
  acceptedProofs: readonly VerifiedContainerInterest[],
): string[] {
  const previouslyHeldIds = new Set(previousHeld.map((p) => p.containerId));
  const acceptedIds = new Set(acceptedProofs.map((p) => p.containerId));
  return proofs
    .map((p) => p.containerId)
    .filter((id) => previouslyHeldIds.has(id) && !acceptedIds.has(id));
}
