import { mock } from "bun:test";
import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { createMockEngineClient } from "../engine/mockEngineClient";
import {
  makeOrgReadModelStateFixture,
  makeOrgReadModelUserFixture,
} from "../engineIntegrationHarness";

type Names = ReadonlyMap<string, string>;

function toReadModel({ directory }: OrganizationDirectoryAndGroups) {
  const { currentUser, organizationId, users } = directory;
  return {
    appliedCursor: null,
    dataUsage: null,
    directoryUsers: users.map(({ profileDocumentId, status, userId }) =>
      makeOrgReadModelUserFixture({ profileDocumentId, status, userId }),
    ),
    grants: [],
    groupMembers: [],
    groups: [],
    organizationId,
    paused: false,
    requesterIsAdmin: currentUser.isOrgAdmin,
    state: makeOrgReadModelStateFixture(),
  };
}

/**
 * An engine that holds these members' profiles, as names by user ID. A test
 * counts, delays or refuses a read through `readNames`.
 */
export function createMemberNamesEngine(
  input: {
    readonly names?: Readonly<Record<string, string>>;
    readonly readNames?: (held: Names) => Promise<Names>;
    /** The organization's roster on this device. */
    readonly readRoster?: () => Promise<OrganizationDirectoryAndGroups | null>;
  } = {},
) {
  const held = new Map(Object.entries(input.names ?? {}));
  const readNames = mock(
    async (_userIds: string[]): Promise<Names> =>
      input.readNames ? input.readNames(held) : new Map(held),
  );
  const readRoster = mock(input.readRoster ?? (async () => null));
  const engine = createMockEngineClient({
    dispatch: async (command) => {
      if (command.method === "getOrgReadModel") {
        const roster = await readRoster();
        return roster
          ? { kind: "orgReadModel", readModel: toReadModel(roster) }
          : { kind: "ok" };
      }
      if (command.method !== "resolveDisplayIdentities") return undefined;
      const { input: query } = command;
      const { userIds } = query as { userIds: string[] };
      const names = await readNames(userIds);
      const users = userIds.map((userId) => ({
        displayName: names.get(userId) ?? null,
        userId,
      }));
      return { identities: { devices: [], users }, kind: "displayIdentities" };
    },
  });
  const client: EngineClient = {
    ...engine.client,
    onSlicesInvalidated: (listener) =>
      engine.client.subscribe("contacts", () => listener(["contacts"])),
  };
  return {
    client,
    /** How often the engine was asked to sync at once. */
    countSyncs: () =>
      engine.dispatched.filter(({ method }) => method === "syncNow").length,
    readNames,
    readRoster,
    /** A profile arrives or changes, and so does the contact that shows it. */
    rename(userId: string, name: string) {
      held.set(userId, name);
      engine.emitSlice("contacts");
    },
  };
}

/** A roster with these members, and the profile that each of them has. */
export function createRosterFixture(
  organizationId: string,
  profiles: Readonly<Record<string, string | null>>,
  overrides: Partial<Pick<OrganizationDirectoryUser, "status">> = {},
): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId,
      profileDocumentId: null,
      users: Object.entries(profiles).map(([userId, profileDocumentId]) => ({
        createdAt: "2026-05-20T12:00:00.000Z",
        disabledAt: null,
        disabledByUserId: null,
        encapsulationKeyFingerprint: `encapsulation-${userId}`,
        isPersonalOrganizationOwner: false,
        isSelf: false,
        joinedAt: "2026-05-20T12:00:00.000Z",
        leaveRequest: null,
        profileDocumentId,
        signingKeyFingerprint: `signing-${userId}`,
        status: "active",
        twoFactorRequired: false,
        updatedAt: "2026-05-20T12:00:00.000Z",
        userId,
        ...overrides,
      })),
    },
    groups: [],
    memberGroupId: "members-group-id",
    readModelCursor: "cursor-1",
  };
}
