import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";

export type TodoDirectoryUser =
  OrganizationDirectoryAndGroups["directory"]["users"][number];

/** A complete, typed roster entry for assignee tests. */
export function todoDirectoryUser(
  userId: string,
  status: "active" | "disabled" = "active",
): TodoDirectoryUser {
  return {
    createdAt: "2026-10-01T00:00:00.000Z",
    disabledAt: status === "disabled" ? "2026-11-01T00:00:00.000Z" : null,
    disabledByUserId: null,
    encapsulationKeyFingerprint: `enc-${userId}`,
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-10-01T00:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: null,
    signingKeyFingerprint: `fp-${userId}`,
    status,
    twoFactorRequired: false,
    updatedAt: "2026-11-01T00:00:00.000Z",
    userId,
  };
}
