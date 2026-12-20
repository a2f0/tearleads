import { afterEach, describe, expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "../../engine";
import { enqueueClientWorkflow } from "../engineRemoteWorkflow";
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { getGroupKeyRefusals } from "./engineGroupKeyRefusals";
import {
  API_BASE_URL,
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

/** Connected, and a member of these shared organizations. */
function memberOf(
  organizationIds: readonly string[],
  pausedIds: readonly string[] = [],
): EngineWasmSyncStatus {
  return {
    ...CONNECTED,
    organizationMemberships: [PERSONAL, ...organizationIds].map(
      (organizationId) => ({
        isPersonalOrganizationOwner: organizationId === PERSONAL,
        leaveRequestedAt: null,
        organizationId,
        syncPaused: pausedIds.includes(organizationId),
      }),
    ),
  };
}

afterEach(cleanUp);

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
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length > 0);
    const runs = await enqueueClientWorkflow(
      engine.client,
      async () => engine.rotations().length,
    );
    expect(runs).toBeLessThan(50);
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
      await removeEngineDevice(engine.client, tearleads, "phone", API_BASE_URL),
    ).toMatchObject({ personalOrgRotated: true });
    await until(() => engine.rotations().length === 3);
    expect(engine.rotations()).toEqual([TEAM, PERSONAL, TEAM]);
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

  test.each([
    ["the host lets go", "unbind"],
    ["the user signs out", "signOut"],
  ] as const)("a look ends when %s", async (_name, how) => {
    const { engine, tearleads, unbind } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    engine.looks.push(...Array(1_000).fill({ status: "continue" }));
    engine.emit(memberOf([TEAM]));
    await until(() => engine.rotations().length > 0);
    if (how === "unbind") unbind();
    else tearleads.session.logout();
    await settle();
    const runs = engine.rotations().length;
    await settle();
    expect(engine.rotations()).toHaveLength(runs);
    expect(runs).toBeLessThan(1_000);
    expect(errors).toEqual([]);
  });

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

  test("a refused group of an organization that the user left is forgotten", async () => {
    const { engine } = follow();
    const known = getGroupKeyRefusals(engine.client);
    engine.looks.push({
      refusals: [{ groupId: "g1", reason: "no", userId: null }],
      status: "refused",
    });
    engine.emit(memberOf([TEAM]));
    await until(() => known.getSnapshot().length === 1);
    engine.emit(memberOf([]));
    expect(known.getSnapshot()).toEqual([]);
  });
});
