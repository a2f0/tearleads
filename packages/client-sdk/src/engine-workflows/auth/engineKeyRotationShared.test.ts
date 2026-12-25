import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { EngineWasmSyncStatus } from "../../engine";
import { enqueueClientWorkflow } from "../engineRemoteWorkflow";
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { getGroupKeyRefusals } from "./engineGroupKeyRefusals";
import {
  ALICE,
  CONNECTED,
  cleanUp,
  cleanups,
  follow,
  PERSONAL,
  settle,
  until,
} from "./engineKeyRotation.testFixtures";

const TEAM = "org-team";
const CLUB = "org-club";

/** Connected, and a member of these organizations. */
function memberOf(
  organizationIds: readonly string[],
  pausedIds: readonly string[] = [],
): EngineWasmSyncStatus {
  return {
    ...CONNECTED,
    organizationMemberships: organizationIds.map((organizationId) => ({
      isPersonalOrganizationOwner: organizationId === PERSONAL,
      leaveRequestedAt: null,
      organizationId,
      syncPaused: pausedIds.includes(organizationId),
    })),
  };
}

afterEach(cleanUp);

type Followed = ReturnType<typeof follow>;

function signIn({ session }: Followed["tearleads"], userId: string) {
  session.setContext({
    authToken: "another token",
    defaultOrganizationId: PERSONAL,
    isAuthenticated: true,
    organizationId: PERSONAL,
    userId,
  });
}

/** What ends a look at Team that is under way. */
const ENDINGS: ReadonlyArray<readonly [string, (followed: Followed) => void]> =
  [
    ["the host lets go", ({ unbind }) => unbind()],
    ["the user signs out", ({ tearleads }) => tearleads.session.logout()],
    ["another user signs in", ({ tearleads }) => signIn(tearleads, "bob")],
    ["the user leaves", ({ engine }) => engine.emit(memberOf([]))],
    [
      "the user pauses it",
      ({ engine }) => engine.emit(memberOf([TEAM], [TEAM])),
    ],
  ];

describe("shared organizations", () => {
  test("connecting asks the engine about each organization", async () => {
    const { engine } = follow();
    engine.emit(memberOf([TEAM, CLUB]));
    await until(() => engine.rotations().length === 2);
    expect(engine.rotations()).toEqual([TEAM, CLUB]);
    expect(engine.sent[0]).toMatchObject({ includeAllMembers: true });

    engine.emit({ ...memberOf([TEAM, CLUB]), realtimeState: "disconnected" });
    engine.emit(memberOf([TEAM, CLUB]));
    await until(() => engine.rotations().length === 4);
  });

  test("a paused organization is left alone", async () => {
    const { engine } = follow();
    engine.emit(memberOf([TEAM, CLUB], [TEAM]));
    await settle();
    expect(engine.rotations()).toEqual([CLUB]);
  });

  test("a personal organization is also asked about so invited members rotate", async () => {
    const { engine } = follow();
    engine.emit(memberOf([PERSONAL, TEAM]));
    await until(() => engine.rotations().length === 2);
    expect(engine.rotations()).toEqual([PERSONAL, TEAM]);
    expect(engine.sent[0]).toMatchObject({
      includeAllMembers: true,
      organizationId: PERSONAL,
    });
  });

  test("an organization that the user left is forgotten", async () => {
    const { engine } = follow();
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 1);
    engine.emit(memberOf([]));
    engine.changeFeed();
    await settle();
    expect(engine.rotations()).toHaveLength(1);
  });

  test("a look goes on until it is finished, one organization at a time", async () => {
    const { engine } = follow();
    engine.looks.push(
      { status: "continue" },
      { status: "continue" },
      { status: "rotated" },
      { status: "none" },
    );
    engine.emit(memberOf([TEAM, CLUB]));
    await until(() => engine.rotations().length === 4);
    await settle();
    expect(engine.rotations()).toEqual([TEAM, TEAM, TEAM, CLUB]);
  });

  test("other work gets its turn between the runs of a look", async () => {
    const { engine } = follow();
    engine.looks.push(...Array(50).fill({ status: "continue" }));
    const firstRun = Promise.withResolvers<void>();
    engine.local.orgAnswer = firstRun.promise;
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length > 0);
    const runs = enqueueClientWorkflow(
      engine.client,
      async () => engine.rotations().length,
    );
    firstRun.resolve();
    expect(await runs).toBe(1);
    await until(() => engine.rotations().length === 51);
  });

  test("a changed organization is asked about again", async () => {
    const { engine } = follow();
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 1);
    await settle();
    engine.changeFeed();
    await until(() => engine.rotations().length === 2);
  });

  test("a removal here asks about the shared organizations at once", async () => {
    const { engine, tearleads } = follow();
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 1);
    await settle();
    expect(
      await removeEngineDevice(engine.client, tearleads, "phone"),
    ).toMatchObject({ personalOrgRotated: true });
    await until(() => engine.rotations().length === 2);
    expect(engine.rotations()).toEqual([TEAM, TEAM]);
    expect(engine.sent[1]).toMatchObject({
      operation: "removeDevice",
      organizationId: PERSONAL,
    });
  });

  test("a failed look is reported and tried again", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    engine.refuseNext(2);
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 3);
    await settle();
    expect(engine.rotations()).toHaveLength(3);
    expect(errors).toHaveLength(2);
  });

  /** The engine goes on with it, and then answers from what it has kept. */
  test("a look that the page stops waiting for is asked about again", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    const refusals = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push(null, { refusals, status: "idle" });
    const wait = setTimeout;
    // The page waits for half a minute, which a test cannot.
    const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms = 0,
    ) => wait(run, ms > 25_000 ? 1 : ms)) as typeof setTimeout);
    cleanups.push(() => clock.mockRestore());
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 2);
    await settle();
    expect(errors).toHaveLength(1);
    expect(getGroupKeyRefusals(engine.client).getSnapshot()).toHaveLength(1);
  });

  /** The engine recorded the incident, and the next look comes by itself. */
  test("a refused group is reported and not tried again at once", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (...logged) => void errors.push(logged);
    const refusals = [
      { groupId: "g1", reason: "nobody vouches", userId: "carol" },
    ];
    engine.looks.push({ refusals, status: "refused" });
    engine.emit(memberOf([TEAM]));
    await settle();
    expect(engine.rotations()).toEqual([TEAM]);
    expect(errors).toEqual([
      ["The key of group g1 was refused", "nobody vouches"],
    ]);
  });

  test.each(ENDINGS)("a look ends when %s", async (_name, end) => {
    const followed = follow();
    const { engine, tearleads } = followed;
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    const firstRun = Promise.withResolvers<void>();
    engine.local.orgAnswer = firstRun.promise;
    engine.looks.push(...Array(50).fill({ status: "continue" }));
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length > 0);
    end(followed);
    firstRun.resolve();
    await settle();
    expect(engine.rotations()).toEqual([TEAM]);
    expect(errors).toEqual([]);
  });

  test.each(ENDINGS)("an answer after %s has no effect", async (_name, end) => {
    const followed = follow();
    const { engine, tearleads } = followed;
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    const answer = Promise.withResolvers<void>();
    engine.local.orgAnswer = answer.promise;
    const refusals = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push({ refusals, status: "refused" });
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 1);
    end(followed);
    answer.resolve();
    await settle();
    expect(getGroupKeyRefusals(engine.client).getSnapshot()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a look that a new sign-in of its user interrupts runs again", async () => {
    const { engine, tearleads } = follow();
    const answer = Promise.withResolvers<void>();
    engine.local.orgAnswer = answer.promise;
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length === 1);
    // No sign-out comes first, and the engine reports no lost connection.
    signIn(tearleads, ALICE);
    answer.resolve();
    await until(() => engine.rotations().length === 2);
    await settle();
    expect(engine.rotations()).toHaveLength(2);
  });

  test.each(ENDINGS)(
    "refused groups are forgotten when %s",
    async (_name, end) => {
      const followed = follow();
      const { engine } = followed;
      const known = getGroupKeyRefusals(engine.client);
      engine.looks.push({
        refusals: [{ groupId: "g1", reason: "no", userId: null }],
        status: "refused",
      });
      engine.emit(memberOf([TEAM]));
      await until(() => known.getSnapshot().length === 1);
      end(followed);
      await settle();
      expect(known.getSnapshot()).toEqual([]);
    },
  );

  test("a group that keeps its key is known until a look ends without it", async () => {
    const { engine } = follow();
    const known = getGroupKeyRefusals(engine.client);
    let changes = 0;
    const unsubscribe = known.subscribe(() => {
      changes += 1;
    });
    cleanups.push(unsubscribe);
    const refusals = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push({ refusals, status: "refused" });
    engine.emit(memberOf([TEAM]));
    await until(() => known.getSnapshot().length === 1);
    expect(known.getSnapshot()).toEqual([
      { groupId: "g1", organizationId: TEAM, reason: "no", userId: "carol" },
    ]);

    // The engine repeats it when no look is due, which is no news.
    engine.looks.push({ refusals, status: "idle" });
    engine.changeFeed();
    await until(() => engine.rotations().length === 2);
    await settle();
    expect(known.getSnapshot()).toHaveLength(1);
    expect(changes).toBe(1);

    engine.looks.push({ status: "rotated" });
    engine.changeFeed();
    await until(() => known.getSnapshot().length === 0);
  });

  test("repeating unchanged refusals across multiple organizations keeps stable order without notifying", async () => {
    const { engine } = follow();
    const known = getGroupKeyRefusals(engine.client);
    let changes = 0;
    cleanups.push(
      known.subscribe(() => {
        changes += 1;
      }),
    );
    const refusal = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push(
      { refusals: refusal, status: "refused" },
      { refusals: refusal, status: "refused" },
    );
    engine.emit(memberOf([TEAM, CLUB]));
    await until(() => known.getSnapshot().length === 2);
    const firstOrder = known.getSnapshot();
    expect(firstOrder.map(({ organizationId }) => organizationId)).toEqual([
      CLUB,
      TEAM,
    ]);
    const changesAfterFirst = changes;

    engine.looks.push(
      { refusals: refusal, status: "idle" },
      { refusals: refusal, status: "idle" },
    );
    engine.changeFeed();
    await until(() => engine.rotations().length === 4);
    await settle();
    expect(known.getSnapshot()).toEqual(firstOrder);
    expect(changes).toBe(changesAfterFirst);
  });

  test("a look that returns no status keeps existing refusals", async () => {
    const { engine } = follow();
    const known = getGroupKeyRefusals(engine.client);
    const refusals = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push({ refusals, status: "refused" });
    engine.emit(memberOf([TEAM]));
    await until(() => known.getSnapshot().length === 1);

    engine.looks.push({});
    engine.changeFeed();
    await until(() => engine.rotations().length === 2);
    await settle();
    expect(known.getSnapshot()).toEqual([
      { groupId: "g1", organizationId: TEAM, reason: "no", userId: "carol" },
    ]);
  });

  test("a look that keeps returning continue stops at the run limit and keeps existing refusals", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    const known = getGroupKeyRefusals(engine.client);
    const refusals = [{ groupId: "g1", reason: "no", userId: "carol" }];
    engine.looks.push({ refusals, status: "refused" });
    engine.emit(memberOf([TEAM]));
    await until(() => known.getSnapshot().length === 1);

    for (let i = 0; i < 200; i += 1) {
      engine.looks.push({ status: "continue" });
    }
    engine.changeFeed();
    await until(() => errors.length === 1);
    await settle();
    expect(engine.rotations()).toHaveLength(129);
    expect(known.getSnapshot()).toEqual([
      { groupId: "g1", organizationId: TEAM, reason: "no", userId: "carol" },
    ]);
  });
});
