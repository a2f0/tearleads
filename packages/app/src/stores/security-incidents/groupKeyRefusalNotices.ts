import type { EngineClient } from "@tearleads/client-sdk";
import {
  type GroupKeyRefusal,
  listEngineLocalOrganizations,
} from "@tearleads/client-sdk/engine-workflows";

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
  const known = answer.kind === "orgReadModel" ? answer.readModel : null;
  return {
    groups: new Map(known?.groups.map(({ groupId, name }) => [groupId, name])),
    members: new Map(
      known?.directoryUsers.map((user) => [user.userId, user.displayName]),
    ),
  };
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
  const organizations = await listEngineLocalOrganizations(client);
  const organizationNames = new Map(
    organizations.map(({ name, organizationId }) => [organizationId, name]),
  );
  const organizationIds = new Set(
    refusals.map(({ organizationId }) => organizationId),
  );
  const notices = await Promise.all(
    [...organizationIds].map(async (organizationId) => {
      const { groups, members } = await readOrganizationNames(
        client,
        organizationId,
        userId,
      );
      return refusals
        .filter((refusal) => refusal.organizationId === organizationId)
        .map((refusal) =>
          describeRefusal(refusal, {
            group: (id) => groups.get(id),
            member: (id) => members.get(id) ?? undefined,
            organization: (id) => organizationNames.get(id) ?? undefined,
          }),
        );
    }),
  );
  return notices.flat();
}
