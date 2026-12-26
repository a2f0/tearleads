import type { Device } from "./device";
import type { World } from "./world";
import { createFoldersBatch, shareFoldersWithGroupBatch } from "./worldHelpers";
import type { Group, User } from "./worldTypes";

/**
 * Makes the last look at the members' keys of every organization a day older,
 * so that the next one is due. Nothing else on this install notices.
 */
export function letADayPassSinceKeyLooks(device: Device): void {
  device.storage.sql.run(
    'UPDATE "organization_key_looks" SET looked_at_ms = looked_at_ms - ?',
    [24 * 60 * 60_000],
  );
}

/** One run of the engine's look at a shared organization's keys. */
export interface SharedRotationRun {
  /** Signed requests: commits of a group, and folders that cite a new parent. */
  readonly signedRequests: number;
  /** Folders that each commit gives a new key, in the order they were sent. */
  readonly foldersPerCommit: readonly number[];
  readonly milliseconds: number;
  readonly requests: number;
  readonly rotatedGroupIds: readonly string[];
  readonly status: string;
}

interface SentRequest {
  readonly at: number;
  readonly body: unknown;
  readonly path: string;
}

function countFolders(body: unknown): number {
  const policy =
    body && typeof body === "object" && "groupPolicy" in body
      ? body.groupPolicy
      : null;
  const mutations =
    policy && typeof policy === "object" && "containerMutations" in policy
      ? policy.containerMutations
      : null;
  return Array.isArray(mutations) ? mutations.length : 0;
}

/**
 * Records the runs of `device` from now on that sent something. A run lasts from
 * the read of the user's own devices, which comes first, to the engine's answer.
 */
export function recordSharedRotationRuns(
  device: Device,
): readonly SharedRotationRun[] {
  const runs: SharedRotationRun[] = [];
  let sent: SentRequest[] = [];
  device.transport.overrideResponses(
    () => true,
    ({ body, path }) => {
      sent.push({ at: performance.now(), body, path });
      return null;
    },
  );
  let last: number | null = null;
  device.engine.onSyncStatus(({ lastWorkflowResult: result }) => {
    if (
      result?.kind !== "remoteOrgWorkflow" ||
      result.operation !== "flushPersonalOrgRotation" ||
      result.requestId === last ||
      !result.ok
    )
      return;
    const { rotatedGroupIds, status } = result.data;
    if (!Array.isArray(rotatedGroupIds)) return;
    last = result.requestId;
    const first = sent.findIndex(({ path }) =>
      path.startsWith(`/auth/device-states/${device.userId}`),
    );
    const own = first < 0 ? [] : sent.slice(first);
    sent = [];
    const [start] = own;
    if (!start) return;
    const commits = own.filter(({ path }) => path.endsWith("/policy-commit"));
    const recites = own.filter(({ path }) => path.endsWith("/recite"));
    runs.push({
      foldersPerCommit: commits.map(({ body }) => countFolders(body)),
      milliseconds: Math.round(performance.now() - start.at),
      requests: own.length,
      rotatedGroupIds: rotatedGroupIds.map(String),
      signedRequests: commits.length + recites.length,
      status: String(status),
    });
  });
  return runs;
}

/** Groups of `admin`'s organization with `member`, each with folders of its own. */
export async function openGroupsWithFolders(
  world: World,
  admin: User,
  member: User,
  foldersOfGroups: readonly number[],
): Promise<Group[]> {
  const groups: Group[] = [];
  for (const [index, folderCount] of foldersOfGroups.entries()) {
    const team = index + 1;
    const group = await world.createGroup(admin, `Team ${team}`);
    await world.addToGroup(admin, group, member);
    const names = Array.from(
      { length: folderCount },
      (_, i) => `Team ${team}, folder ${i + 1}`,
    );
    const folders = await createFoldersBatch(
      world,
      admin,
      world.root(admin),
      names,
    );
    await shareFoldersWithGroupBatch(world, admin, folders, group, "write");
    groups.push(group);
  }
  return groups;
}
