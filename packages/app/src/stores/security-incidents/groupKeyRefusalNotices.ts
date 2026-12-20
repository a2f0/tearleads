import type { EngineClient } from "@tearleads/client-sdk";
import {
  type GroupKeyRefusal,
  listEngineAllDocuments,
  listEngineLocalOrganizations,
  projectEngineDirectoryAndGroups,
} from "@tearleads/client-sdk/engine-workflows";
import {
  getLocalRosterProfileDisplayNames,
  getRosterProfileBindingsByLocalId,
} from "../org-manager/rosterProfileDisplayNames";

/** A group that keeps an old key, in the names that the user knows. */
export interface GroupKeyRefusalNotice {
  /** The group's name, or its id if this device has no name for it. */
  readonly group: string;
  /** The same for the same group and member, so that a dismissal can keep it. */
  readonly id: string;
  /** The member whose keys were refused, or null if it is about nobody. */
  readonly member: string | null;
  readonly organization: string | null;
}

type ReadName = (id: string) => string | undefined;

function describeRefusal(
  refusal: GroupKeyRefusal,
  names: {
    readonly group?: ReadName;
    readonly member?: ReadName;
    readonly organization?: ReadName;
  },
): GroupKeyRefusalNotice {
  const { groupId, organizationId, userId } = refusal;
  return {
    group: names.group?.(groupId) || groupId,
    id: [organizationId, groupId, userId ?? ""].join("\0"),
    member: userId === null ? null : names.member?.(userId) || userId,
    organization: names.organization?.(organizationId) || null,
  };
}

/** For a device that cannot read its own names. */
export function describeGroupKeyRefusalsByIds(
  refusals: ReadonlyArray<GroupKeyRefusal>,
): ReadonlyArray<GroupKeyRefusalNotice> {
  return refusals.map((refusal) => describeRefusal(refusal, {}));
}

async function readOrganizationNames(
  client: EngineClient,
  organizationId: string,
  userId: string | null,
) {
  const answer = await client.dispatch({
    method: "getOrgReadModel",
    organizationId,
    ...(userId === null ? {} : { requesterUserId: userId }),
  });
  return answer.kind === "orgReadModel"
    ? projectEngineDirectoryAndGroups(answer.readModel, userId)
    : null;
}

/**
 * Names the groups and members from what this device holds, without a request.
 * The refusals can be about any organization, not only the one in use.
 */
export async function loadGroupKeyRefusalNotices(input: {
  readonly client: EngineClient;
  readonly refusals: ReadonlyArray<GroupKeyRefusal>;
  readonly userId: string | null;
}): Promise<ReadonlyArray<GroupKeyRefusalNotice>> {
  const { client, refusals, userId } = input;
  if (refusals.length === 0) return [];
  const [organizations, contacts] = await Promise.all([
    listEngineLocalOrganizations(client),
    listEngineAllDocuments(client, { documentKind: "contact" }),
  ]);
  const organizationNames = new Map(
    organizations.map(({ name, organizationId }) => [organizationId, name]),
  );
  const organizationIds = new Set(
    refusals.map(({ organizationId }) => organizationId),
  );
  const notices = await Promise.all(
    [...organizationIds].map(async (organizationId) => {
      const known = await readOrganizationNames(client, organizationId, userId);
      const groups = new Map(
        known?.groups.map(({ groupId, name }) => [groupId, name]),
      );
      const members = getLocalRosterProfileDisplayNames({
        documents: { rows: contacts, totalCount: contacts.length },
        profileBindingsByLocalId: getRosterProfileBindingsByLocalId({
          organizationId,
          users: known?.directory.users ?? [],
        }),
      });
      return refusals
        .filter((refusal) => refusal.organizationId === organizationId)
        .map((refusal) =>
          describeRefusal(refusal, {
            group: (id) => groups.get(id),
            member: (id) => members.get(id),
            organization: (id) => organizationNames.get(id) ?? undefined,
          }),
        );
    }),
  );
  return notices.flat();
}
