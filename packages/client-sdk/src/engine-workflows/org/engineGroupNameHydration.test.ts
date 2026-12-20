import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  cacheEngineCustomGroupName,
  hydrateEngineCustomGroupNames,
} from "./engineGroupNameHydration";

const GROUP = "group-1";
const STATE = "a".repeat(64);

afterEach(() => {
  setSystemTime();
});

const directory = {
  groups: [
    {
      currentState: { stateHash: STATE },
      groupId: GROUP,
      isBuiltin: false,
      name: "",
      nameUnreadable: false,
    },
  ],
  memberGroupId: "members",
} as unknown as OrganizationDirectoryAndGroups;

/** A page whose session is not there yet, so that no name can be read. */
function pageWithoutSession() {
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
  const load = async () => {
    const hydrated = await hydrateEngineCustomGroupNames({
      client,
      directory,
      onMissed: (delayMs) => waits.push(delayMs),
      tearleads,
    });
    return hydrated.groups[0]?.name;
  };
  return { attempts: () => attempts, client, load, waits };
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
  cacheEngineCustomGroupName(page.client, GROUP, STATE, "Family");
  expect(await page.load()).toBe("Family");
  expect(page.waits).toHaveLength(1);
  expect(page.attempts()).toBe(1);
});
