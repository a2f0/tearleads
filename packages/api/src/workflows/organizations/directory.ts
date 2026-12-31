import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import type { OrganizationDirectoryResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { OrganizationManagerError } from "./errors";
import { isOrganizationProfileDocument } from "./profiles/profileDocumentValidity";
import { listValidRosterProfileDocumentIds } from "./profiles/rosterProfileDocumentValidity";
import {
  listOrganizationRosterEntries,
  toOrganizationDirectoryUser,
} from "./roster";
import { loadUsersById } from "./users";

type OrganizationDirectoryUser = OrganizationDirectoryResponse["users"][number];

function compareOrganizationDirectoryUsers(
  left: OrganizationDirectoryUser,
  right: OrganizationDirectoryUser,
): number {
  return compareCanonicalStrings(left.userId, right.userId);
}

async function loadOrganizationProfileDocumentId(input: {
  executor: DatabaseSession;
  organizationId: string;
}): Promise<string | null> {
  const [organization] = await input.executor
    .select({
      profileDocumentId: organizations.profileDocumentId,
    })
    .from(organizations)
    .where(eq(organizations.id, input.organizationId))
    .limit(1);

  if (!organization) {
    throw new OrganizationManagerError("Organization not found", 404);
  }

  return organization.profileDocumentId;
}

/**
 * The stored pointer was valid when written, but an admin can later link the
 * document elsewhere; like roster pointers, it is re-checked on every read.
 */
async function loadValidOrganizationProfileDocumentId(input: {
  executor: DatabaseSession;
  organizationId: string;
}): Promise<string | null> {
  const profileDocumentId = await loadOrganizationProfileDocumentId(input);
  return profileDocumentId &&
    (await isOrganizationProfileDocument({ ...input, profileDocumentId }))
    ? profileDocumentId
    : null;
}

export async function loadOrganizationDirectoryInTransaction(input: {
  readonly executor: DatabaseSession;
  readonly isOrgAdmin: boolean;
  readonly organizationId: string;
  readonly sessionUserId: string;
}): Promise<OrganizationDirectoryResponse> {
  const profileDocumentId = await loadValidOrganizationProfileDocumentId(input);
  const rosterEntries = await listOrganizationRosterEntries(input);
  const validProfileDocumentIds = await listValidRosterProfileDocumentIds({
    executor: input.executor,
    organizationId: input.organizationId,
    profileDocumentIds: rosterEntries.flatMap((entry) =>
      entry.profileDocumentId ? [entry.profileDocumentId] : [],
    ),
  });
  const usersById = await loadUsersById(
    input.executor,
    rosterEntries.map((entry) => entry.userId),
  );

  return {
    organizationId: input.organizationId,
    profileDocumentId,
    currentUser: {
      isOrgAdmin: input.isOrgAdmin,
    },
    users: rosterEntries
      .flatMap((rosterEntry) => {
        const user = usersById.get(rosterEntry.userId);
        if (!user) {
          return [];
        }

        const directoryUser = toOrganizationDirectoryUser({
          rosterEntry:
            rosterEntry.profileDocumentId &&
            !validProfileDocumentIds.has(rosterEntry.profileDocumentId)
              ? { ...rosterEntry, profileDocumentId: null }
              : rosterEntry,
          sessionUserId: input.sessionUserId,
          user,
        });
        // A pending leave request is for administrators to act on. Other
        // members see only their own.
        return [
          input.isOrgAdmin || directoryUser.isSelf
            ? directoryUser
            : { ...directoryUser, leaveRequest: null },
        ];
      })
      .sort(compareOrganizationDirectoryUsers),
  };
}
