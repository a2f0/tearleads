import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflowError";
import {
  type GroupNameEvent,
  type GroupNameState,
  groupNameRetryDelay,
  isGroupNameDue,
  nextGroupNameState,
  readGroupNames,
  shownGroupName,
} from "./engineGroupNameState";

const KEY = "group-1:state-1";
const KEY_STATES = "admins-1|members-1";
const START = 1_000_000;
const noKey = new Error("[crypto_error] container KEK target unreachable");
const unreadable = new Error("[group_name_unreadable] invalid name");

afterEach(() => {
  setSystemTime();
});

function refusal(details: { errorCode?: string; status?: number }) {
  const operation = "loadPolicyHistory";
  return new EngineRemoteWorkflowError("no", { ...details, operation });
}

/** Reads one name; each attempt to open it ends as the next of `outcomes`. */
async function read(
  cache: Map<string, GroupNameState>,
  outcomes: Array<Error | string>,
  keySources: Array<() => Promise<unknown>> = [],
): Promise<GroupNameState | undefined> {
  const load = async () => async () => {
    const outcome = outcomes.shift();
    if (typeof outcome !== "string") throw outcome;
    return outcome;
  };
  const names = [{ key: KEY, load }];
  await readGroupNames({ cache, keySources, keyStates: KEY_STATES, names });
  return cache.get(KEY);
}

/**
 * Reads the names of `groups` whenever one is due, after a sync every second, and
 * returns which group was asked for in which second. Those in `faulty` fail.
 */
async function readsDuring(
  seconds: number,
  groups: ReadonlyArray<string>,
  faulty: ReadonlyArray<string>,
): Promise<Array<readonly [second: number, group: string]>> {
  const cache = new Map<string, GroupNameState>();
  const asked: Array<readonly [number, string]> = [];
  for (let second = 0; second < seconds; second += 1) {
    const now = START + second * 1_000;
    setSystemTime(now);
    const due = groups.filter((key) =>
      isGroupNameDue(cache.get(key), KEY_STATES, now),
    );
    const names = due.map((key) => ({
      key,
      load: async () => {
        asked.push([second, key]);
        if (faulty.includes(key)) throw new Error("server error");
        return async () => `Name of ${key}`;
      },
    }));
    const keyStates = KEY_STATES;
    await readGroupNames({ cache, keySources: [], keyStates, names });
  }
  return asked;
}

describe("readGroupNames", () => {
  test("a name whose key is missing is read again, and then shown", async () => {
    const cache = new Map<string, GroupNameState>();
    setSystemTime(START);
    const missed = await read(cache, [noKey]);
    expect(missed).toMatchObject({ status: "missed" });
    // The read itself makes the page read its names again at once.
    const soon = START + 100;
    expect(isGroupNameDue(missed, KEY_STATES, soon)).toBe(false);
    expect(isGroupNameDue(missed, "admins-1|members-2", soon)).toBe(true);
    expect(isGroupNameDue(missed, KEY_STATES, START + 10_000)).toBe(true);

    const opened = await read(cache, ["Family"]);
    expect(opened).toEqual({ name: "Family", status: "opened" });
    expect(isGroupNameDue(opened, "admins-9", START * 9)).toBe(false);
  });

  test("only a name that does not open with its key is given up", async () => {
    const asked: string[] = [];
    const source = async () => asked.push("members");
    const state = await read(new Map(), [unreadable], [source]);
    expect(state).toEqual({ status: "unreadable" });
    expect(asked).toEqual([]);
    expect(isGroupNameDue(state, "admins-2", START * 9)).toBe(false);
  });

  test("a refused group is asked for again only if its admins change", async () => {
    for (const refused of [
      refusal({ status: 403 }),
      refusal({ status: 404 }),
      refusal({ status: 410 }),
      refusal({ errorCode: "false_group_policy" }),
    ]) {
      const state = await read(new Map(), [refused]);
      expect(isGroupNameDue(state, KEY_STATES, Number.MAX_VALUE)).toBe(false);
      expect(groupNameRetryDelay([state], START)).toBeNull();
      expect(isGroupNameDue(state, "admins-2|members-1", START)).toBe(true);
    }
    for (const passing of [refusal({ status: 503 }), refusal({})]) {
      const state = await read(new Map(), [passing]);
      expect(isGroupNameDue(state, KEY_STATES, Number.MAX_VALUE)).toBe(true);
    }
  });

  test("a missing key is looked for in one place after the other", async () => {
    const asked: string[] = [];
    const keySources = ["folder", "members", "unused"].map(
      (name) => async () => asked.push(name),
    );
    const outcomes = [noKey, noKey, "Family"];
    const opened = await read(new Map(), outcomes, keySources);
    expect(opened).toEqual({ name: "Family", status: "opened" });
    expect(asked).toEqual(["folder", "members"]);
    expect(keySources).toHaveLength(1);
  });

  test("a refused source of keys is not a refused group", async () => {
    const asked: string[] = [];
    const refusedSource = async () => {
      asked.push("refused");
      throw refusal({ status: 403 });
    };
    const missed = await read(new Map(), [noKey, noKey], [refusedSource]);
    expect(isGroupNameDue(missed, KEY_STATES, Number.MAX_VALUE)).toBe(true);

    const next = async () => asked.push("next");
    const outcomes = [noKey, noKey, "Family"];
    const opened = await read(new Map(), outcomes, [refusedSource, next]);
    expect(opened).toEqual({ name: "Family", status: "opened" });
    expect(asked).toEqual(["refused", "refused", "next"]);
  });

  test("twenty groups that fail cost a server little more than one", async () => {
    const groups = Array.from({ length: 20 }, (_, index) => `group-${index}`);
    const one = await readsDuring(60, ["group-0"], groups);
    expect(one.map(([second]) => second)).toEqual([0, 10, 30]);

    const twenty = await readsDuring(60, groups, groups);
    expect(twenty.map(([second]) => second)).toEqual([0, 0, 10, 10, 30, 30]);
    // Each read begins with groups that have not been asked for.
    expect(new Set(twenty.map(([, group]) => group)).size).toBe(6);
  });

  test("a group with a fault of its own does not hide the others", async () => {
    const groups = ["a", "b", "c", "d", "e"];
    const one = await readsDuring(10, groups, ["a"]);
    expect(one.map(([, group]) => group)).toEqual(groups);
    const two = await readsDuring(11, groups, ["a", "b"]);
    const asked = two.map(([, group]) => group);
    expect(asked).toEqual(["a", "b", "c", "d", "e", "a", "b"]);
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
  const missed = (attempt: number): GroupNameEvent => ({
    at: 0,
    attempt,
    keyStates: "",
    type: "missed",
  });

  test("a name that is missed again and again is asked for less often", () => {
    const waits = [1, 2, 3, 4, 50].map((attempt) => {
      const state = nextGroupNameState(undefined, missed(attempt));
      return state.status === "missed" ? state.retryAt / 1_000 : -1;
    });
    expect(waits).toEqual([10, 20, 40, 60, 60]);
  });

  test("a late failure does not take back a name that a commit has shown", () => {
    const opened = { name: "Family", status: "opened" } as const;
    for (const event of [missed(1), { type: "unreadable" }] as const) {
      expect(nextGroupNameState(opened, event)).toEqual(opened);
    }
  });
});

test("only a name that did not open is shown as unreadable", async () => {
  const shown = async (outcome: Error | string) =>
    shownGroupName(await read(new Map(), [outcome]));
  expect(await shown("Family")).toEqual({
    name: "Family",
    nameUnreadable: false,
  });
  expect(await shown(unreadable)).toEqual({ name: "", nameUnreadable: true });
  expect(await shown(noKey)).toEqual({ name: "", nameUnreadable: false });
  expect(shownGroupName(undefined)).toEqual({
    name: "",
    nameUnreadable: false,
  });
});
