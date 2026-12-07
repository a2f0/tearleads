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
