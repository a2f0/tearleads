import { isPrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { Device } from "./device";
import type { World } from "./world";
import type { User } from "./worldTypes";

/** The server's copy of a group, or null while the server is preparing it. */
async function readGroupPolicy(device: Device, groupId: string) {
  const response = await fetch(
    `${device.apiOrigin}/principals/group/${groupId}/policy`,
    { headers: { authorization: `Bearer ${device.sdk.session.authToken}` } },
  );
  if (response.status === 202) return null;
  if (response.status !== 200)
    throw new Error(`group ${groupId} answered ${response.status}`);
  const policy: unknown = await response.json();
  if (!isPrincipalPolicyBundleResponse(policy))
    throw new Error(`group ${groupId} answered with no policy`);
  return policy;
}

/** The ids of the folders that the group's signed policy grants, sorted. */
export async function readGrantedFolderIds(
  device: Device,
  groupId: string,
): Promise<string[]> {
  const policy = await readGroupPolicy(device, groupId);
  if (!policy) throw new Error(`group ${groupId} is not ready`);
  return policy.currentGrants.map(({ containerId }) => containerId).sort();
}

/**
 * The epoch of the user key that the server's copy of a group wraps its key to
 * for `userId`, or null while the server is still preparing the policy.
 */
export async function readMemberKeyEpoch(
  device: Device,
  groupId: string,
  userId: string,
): Promise<number | null> {
  const policy = await readGroupPolicy(device, groupId);
  if (!policy) return null;
  const own = policy.currentMemberEnvelopes.envelopes.find(
    (envelope) => envelope.userId === userId,
  );
  if (!own) throw new Error(`${userId} has no envelope in group ${groupId}`);
  return own.userKeyEpoch;
}

/** Gives `member` a new key while none of `admins` is online. */
export async function renewMemberKey(
  world: World,
  member: User,
  admins: readonly User[],
): Promise<void> {
  const [laptop] = member.devices;
  if (!laptop) throw new Error(`${member.name} has no device`);
  const phone = await world.restartDevice(
    member,
    await world.newDevice(member, { persistent: true }),
  );
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  for (const device of admins.flatMap((admin) => admin.devices.slice(0, 1))) {
    await device.idle();
    device.setOnline(false);
  }
  const outcome = await laptop.sdk.devices.remove(phoneId);
  if (outcome.status !== "removed" || outcome.thisInstall)
    throw new Error(`the phone was not removed: ${JSON.stringify(outcome)}`);
  member.devices.splice(member.devices.indexOf(phone), 1);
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
