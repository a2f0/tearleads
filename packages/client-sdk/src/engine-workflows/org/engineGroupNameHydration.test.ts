import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  API_BASE_URL,
  AUTHOR_RUNTIME,
  createGroupEngine,
  GROUP_ID,
  STATE_HASH,
} from "../../../test/helpers/client/signedGroupTestEngine";
import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  cacheEngineCustomGroupName,
  hydrateEngineCustomGroupNames,
} from "./engineGroupNameHydration";

afterEach(() => {
  setSystemTime();
});

const directory = {
  groups: [
    {
      currentState: { stateHash: STATE_HASH },
      groupId: GROUP_ID,
      isBuiltin: false,
      name: "",
      nameUnreadable: false,
    },
  ],
  memberGroupId: "members",
} as unknown as OrganizationDirectoryAndGroups;

/** A page whose session is not there yet, so that no name can be read. */
function pageWithoutSession(shown = directory) {
  const client = {} as EngineClient;
  const waits: number[] = [];
  let attempts = 0;
  const tearleads = {
    identity: { signingFingerprint: null },
    runtime: {
      input: () => {
        attempts += 1;
        return { auth: { isAuthenticated: false }, crypto: {} };
      },
    },
    session: { organizationId: null, userId: null },
  } as unknown as Tearleads;
  const hydrate = () =>
    hydrateEngineCustomGroupNames({
      client,
      directory: shown,
      onMissed: (delayMs) => waits.push(delayMs),
      tearleads,
    });
  const load = async () => (await hydrate()).groups[0]?.name;
  return { attempts: () => attempts, client, hydrate, load, waits };
}

test("a name that could not be read says when to ask again", async () => {
  const page = pageWithoutSession();
  setSystemTime(1_000_000);
  expect(await page.load()).toBe("");
  expect(page.waits).toEqual([10_000]);

  // Something else changed meanwhile. The wait goes on, and does not start anew.
  setSystemTime(1_004_000);
  expect(await page.load()).toBe("");
  expect(page.waits).toEqual([10_000, 6_000]);
  expect(page.attempts()).toBe(1);

  setSystemTime(1_010_000);
  expect(await page.load()).toBe("");
  expect(page.waits).toEqual([10_000, 6_000, 20_000]);
  expect(page.attempts()).toBe(2);
});

test("a name that is known asks for nothing more", async () => {
  const page = pageWithoutSession();
  expect(await page.load()).toBe("");
  cacheEngineCustomGroupName(page.client, GROUP_ID, STATE_HASH, "Family");
  expect(await page.load()).toBe("Family");
  expect(page.waits).toHaveLength(1);
  expect(page.attempts()).toBe(1);
});

test("a name that the engine calls unreadable is not read again", async () => {
  const groups = directory.groups.map((group) => ({
    ...group,
    nameUnreadable: true,
  }));
  const page = pageWithoutSession({ ...directory, groups });
  const hydrated = await page.hydrate();
  expect(hydrated.groups).toEqual(groups);
  expect(page.waits).toEqual([]);
  expect(page.attempts()).toBe(0);
});

test("a name that the engine cannot open is marked as unreadable", async () => {
  const signedIn = {
    identity: { signingFingerprint: null, snapshot: null },
    runtime: { input: () => AUTHOR_RUNTIME },
    session: { authToken: null, captureSignIn: () => () => true },
  } as unknown as Tearleads;
  const load = async (openGroupNameError?: Error) => {
    const { client } = await createGroupEngine({
      groupRole: "custom",
      hasReadModel: true,
      openGroupNameError,
      signedGroupName: "Family",
    });
    const hydrated = await hydrateEngineCustomGroupNames({
      apiBaseUrl: API_BASE_URL,
      client,
      directory,
      tearleads: signedIn,
    });
    return hydrated.groups[0];
  };

  const unreadable = new Error("[group_name_unreadable] invalid name");
  expect(await load(unreadable)).toMatchObject({
    name: "",
    nameUnreadable: true,
  });
  // A key that is not there yet, and a name that opens, are not marked.
  expect(await load(new Error("no key"))).toMatchObject({
    name: "",
    nameUnreadable: false,
  });
  expect(await load()).toMatchObject({ name: "Family", nameUnreadable: false });
});
