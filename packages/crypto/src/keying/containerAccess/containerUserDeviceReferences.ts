import { throwVerification } from "../core/shared";
import {
  normalizeReferencedUserDeviceHeads,
  referencedUserDeviceKey,
} from "../userDeviceState/userDeviceHead";
import type { ReferencedUserDeviceHead } from "../userDeviceState/userDeviceStateTypes";
import type { ContainerDirectGrant } from "./containerAccessTypes";

export function upsertReferencedUserDeviceHead(
  userHeads: readonly ReferencedUserDeviceHead[],
  userHead: ReferencedUserDeviceHead,
): ReferencedUserDeviceHead[] {
  const nextUserHeads = userHeads.filter(
    (existingHead) =>
      referencedUserDeviceKey(existingHead) !==
      referencedUserDeviceKey(userHead),
  );
  nextUserHeads.push(userHead);
  return normalizeReferencedUserDeviceHeads(nextUserHeads);
}

export function removeReferencedUserDeviceHead(
  userHeads: readonly ReferencedUserDeviceHead[],
  revokedGrant: Pick<ContainerDirectGrant, "subjectId" | "subjectType">,
): ReferencedUserDeviceHead[] {
  if (revokedGrant.subjectType !== "user") {
    return normalizeReferencedUserDeviceHeads(userHeads);
  }
  return normalizeReferencedUserDeviceHeads(
    userHeads.filter(
      (userHead) =>
        referencedUserDeviceKey(userHead) !== revokedGrant.subjectId,
    ),
  );
}

export function assertContainerUserDeviceReferencesProgress(
  previous: readonly ReferencedUserDeviceHead[],
  next: readonly ReferencedUserDeviceHead[],
): void {
  const previousById = new Map(
    previous.map((head) => [referencedUserDeviceKey(head), head]),
  );
  for (const head of next) {
    const prior = previousById.get(referencedUserDeviceKey(head));
    if (!prior) continue;
    if (head.userKeyEpoch < prior.userKeyEpoch) {
      throwVerification(
        "rollback",
        "Container user device reference regresses below its signed predecessor",
      );
    }
    if (
      head.userDeviceStateHash === prior.userDeviceStateHash &&
      (head.userKeyEpoch !== prior.userKeyEpoch ||
        head.keyFingerprint !== prior.keyFingerprint)
    ) {
      throwVerification(
        "equivocation",
        "Container user device reference conflicts at the same state hash",
      );
    }
    if (
      head.userKeyEpoch === prior.userKeyEpoch &&
      head.keyFingerprint !== prior.keyFingerprint
    ) {
      throwVerification(
        "equivocation",
        "Container user device reference conflicts at the same key epoch",
      );
    }
  }
}
