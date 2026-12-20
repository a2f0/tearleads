import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  type GroupNameState,
  groupNameRetryDelay,
  isGroupNameDue,
  nextGroupNameState,
  readGroupName,
} from "./engineGroupNameState";

const KEY = "group-1:state-1";
const noKey = new Error("[crypto_error] container KEK target unreachable");
const unreadable = new Error("[group_name_unreadable] invalid name");

afterEach(() => {
  setSystemTime();
});

/** Reads the name; each attempt to open it ends as the next of `outcomes`. */
async function read(
  cache: Map<string, GroupNameState>,
  outcomes: Array<Error | string>,
  keySources: Array<() => Promise<unknown>> = [],
) {
  return readGroupName({
    cache,
    key: KEY,
    keySources,
    keyStates: "admins-1|members-1",
    load: async () => async () => {
      const outcome = outcomes.shift();
      if (typeof outcome !== "string") throw outcome;
      return outcome;
    },
  });
}

describe("readGroupName", () => {
  test("a name whose key is missing is read again, and then shown", async () => {
    const cache = new Map<string, GroupNameState>();
    setSystemTime(1_000_000);
    expect(await read(cache, [noKey])).toMatchObject({ status: "missed" });
    const missed = cache.get(KEY);
    // The read itself makes the page read its names again at once.
    expect(isGroupNameDue(missed, "admins-1|members-1", 1_000_100)).toBe(false);
    expect(isGroupNameDue(missed, "admins-1|members-2", 1_000_100)).toBe(true);
    expect(isGroupNameDue(missed, "admins-1|members-1", 1_001_000)).toBe(true);

    expect(await read(cache, ["Family"])).toEqual({
      name: "Family",
      status: "opened",
    });
    expect(isGroupNameDue(cache.get(KEY), "admins-9", 9_000_000)).toBe(false);
  });

  test("a failed read is no unreadable name", async () => {
    const cache = new Map<string, GroupNameState>();
    const state = await readGroupName({
      cache,
      key: KEY,
      keySources: [],
      keyStates: "",
      load: () => Promise.reject(new Error("offline")),
    });
    expect(state.status).toBe("missed");
  });

  test("only a name that does not open with its key is given up", async () => {
    const cache = new Map<string, GroupNameState>();
    const asked: string[] = [];
    const source = async () => asked.push("members");
    expect(await read(cache, [unreadable], [source])).toEqual({
      status: "unreadable",
    });
    expect(asked).toEqual([]);
    expect(isGroupNameDue(cache.get(KEY), "admins-2", 9_000_000)).toBe(false);
  });

  test("a missing key is looked for in one place after the other", async () => {
    const cache = new Map<string, GroupNameState>();
    const asked: string[] = [];
    const keySources = ["folder", "members", "unused"].map(
      (name) => async () => asked.push(name),
    );
    const opened = await read(cache, [noKey, noKey, "Family"], keySources);
    expect(opened).toEqual({ name: "Family", status: "opened" });
    expect(asked).toEqual(["folder", "members"]);
    expect(keySources).toHaveLength(1);
  });
});

describe("groupNameRetryDelay", () => {
  const missed = (retryAt: number): GroupNameState => ({
    attempts: 1,
    keyStates: "",
    retryAt,
    status: "missed",
  });

  test("waits for the first missed name only", () => {
    const opened = { name: "Family", status: "opened" } as const;
    const states = [undefined, opened, missed(5_000), missed(3_000)];
    expect(groupNameRetryDelay(states, 1_000)).toBe(2_000);
    expect(groupNameRetryDelay(states, 9_000)).toBe(0);
  });

  test("waits for nothing once every name is settled", () => {
    const settled = [
      undefined,
      { name: "Family", status: "opened" },
      { status: "unreadable" },
    ] as const;
    expect(groupNameRetryDelay(settled, 0)).toBeNull();
  });
});

describe("nextGroupNameState", () => {
  test("a name that is missed again and again is asked for less often", () => {
    const missed = { at: 0, keyStates: "", type: "missed" } as const;
    let state: GroupNameState | undefined;
    const waits: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      state = nextGroupNameState(state, missed);
      waits.push(state.status === "missed" ? state.retryAt / 1_000 : -1);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  });

  test("a late failure does not take back a name that a commit has shown", () => {
    const opened = { name: "Family", status: "opened" } as const;
    for (const event of [
      { at: 0, keyStates: "", type: "missed" },
      { type: "refused" },
    ] as const) {
      expect(nextGroupNameState(opened, event)).toEqual(opened);
    }
  });
});
