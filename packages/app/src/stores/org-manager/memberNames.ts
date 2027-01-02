import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import {
  projectEngineDirectoryAndGroups,
  resolveEngineDisplayIdentities,
  subscribeEngineSliceInvalidations,
} from "@tearleads/client-sdk/engine-workflows";

interface RosterReader {
  readonly engineClient: EngineClient;
  readonly organizationId: string;
  readonly userId: string;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/** The organization's roster and groups as this device holds them. */
async function loadLocalRoster({
  engineClient,
  organizationId,
  userId,
}: RosterReader) {
  const answer = await engineClient.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: userId,
  });
  return answer.kind === "orgReadModel"
    ? projectEngineDirectoryAndGroups(answer.readModel, userId)
    : null;
}

/** The members' names by user ID, from the profiles that this device holds. */
async function loadMemberNames(
  { engineClient, organizationId, userId }: RosterReader,
  userIds: string[],
): Promise<ReadonlyMap<string, string>> {
  const resolved = await resolveEngineDisplayIdentities(engineClient, {
    organizationId,
    requesterUserId: userId,
    userIds,
  });
  const names = new Map<string, string>();
  for (const user of resolved.users) {
    if (user.displayName) names.set(user.userId, user.displayName);
  }
  return names;
}

/**
 * Reports the names of these members now, and again after each change to a
 * contact, until the returned function is called. Only the newest read reports
 * names. A read that fails after a newer one started is reported as superseded.
 */
export function watchMemberNames(
  reader: RosterReader,
  input: {
    readonly onFailure: (error: unknown, superseded: boolean) => void;
    readonly onNames: (names: ReadonlyMap<string, string>) => void;
    readonly users: ReadonlyArray<OrganizationDirectoryUser>;
  },
): () => void {
  const userIds = input.users
    .filter((user) => user.profileDocumentId)
    .map((user) => user.userId);
  if (userIds.length === 0) {
    input.onNames(NO_NAMES);
    return () => undefined;
  }
  let stopped = false;
  let newest = 0;
  const read = async () => {
    const current = ++newest;
    try {
      const names = await loadMemberNames(reader, userIds);
      if (!stopped && current === newest) input.onNames(names);
    } catch (error) {
      if (!stopped) input.onFailure(error, current !== newest);
    }
  };
  const unsubscribe = subscribeEngineSliceInvalidations(
    reader.engineClient,
    ["contacts"],
    () => void read(),
  );
  void read();
  return () => {
    stopped = true;
    unsubscribe();
  };
}

/**
 * The same for a whole roster: the reconciled one, or the one on this device if
 * `roster` is undefined. The names come with the roster they belong to, which
 * is null if it is another organization's.
 */
export function watchRosterNames(
  reader: RosterReader & {
    readonly roster: OrganizationDirectoryAndGroups | null | undefined;
  },
  input: {
    readonly onFailure: (error: unknown, superseded: boolean) => void;
    readonly onNames: (
      names: ReadonlyMap<string, string>,
      roster: OrganizationDirectoryAndGroups | null,
    ) => void;
  },
): () => void {
  let stopped = false;
  let stopNames: () => void = () => undefined;
  const roster =
    reader.roster === undefined
      ? loadLocalRoster(reader)
      : Promise.resolve(reader.roster);
  void roster
    .then((loaded) => {
      if (stopped) return;
      const own =
        loaded?.directory.organizationId === reader.organizationId
          ? loaded
          : null;
      stopNames = watchMemberNames(reader, {
        onFailure: input.onFailure,
        onNames: (names) => input.onNames(names, own),
        users: own?.directory.users ?? [],
      });
    })
    .catch((error: unknown) => {
      if (!stopped) input.onFailure(error, false);
    });
  return () => {
    stopped = true;
    stopNames();
  };
}
