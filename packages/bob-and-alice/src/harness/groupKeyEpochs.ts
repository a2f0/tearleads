import type { Device } from "./device";

/**
 * The epoch of the user key that the server's copy of a group wraps its key to
 * for `userId`, or null while the server is still preparing the policy.
 */
export async function readMemberKeyEpoch(
  device: Device,
  groupId: string,
  userId: string,
): Promise<number | null> {
  const response = await fetch(
    `${device.apiOrigin}/principals/group/${groupId}/policy`,
    { headers: { authorization: `Bearer ${device.sdk.session.authToken}` } },
  );
  if (response.status === 202) return null;
  if (response.status !== 200)
    throw new Error(`group ${groupId} answered ${response.status}`);
  const policy = (await response.json()) as {
    readonly currentMemberEnvelopes: {
      readonly envelopes: ReadonlyArray<{
        readonly userId: string;
        readonly userKeyEpoch: number;
      }>;
    };
  };
  const own = policy.currentMemberEnvelopes.envelopes.find(
    (envelope) => envelope.userId === userId,
  );
  if (!own) throw new Error(`${userId} has no envelope in group ${groupId}`);
  return own.userKeyEpoch;
}

/** The Admins and Members groups of the organization `device` works in. */
export async function loadBuiltinGroupIds(
  device: Device,
): Promise<readonly [admins: string, members: string]> {
  const directory = await device.sdk.organizations.loadDirectoryAndGroups();
  const members = directory?.memberGroupId;
  const admins = directory?.groups.find(
    (group) => group.isBuiltin && group.groupId !== members,
  )?.groupId;
  if (!admins || !members) throw new Error("expected Admins and Members");
  return [admins, members];
}
