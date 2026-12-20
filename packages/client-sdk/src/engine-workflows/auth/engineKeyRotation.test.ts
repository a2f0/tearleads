import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { Tearleads } from "../../Tearleads";
import { enqueueClientWorkflow } from "../engineRemoteWorkflow";
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { bindEngineKeyRotation } from "./engineKeyRotation";
import {
  ALICE,
  API_BASE_URL,
  CONNECTED,
  cleanUp,
  cleanups,
  createEngine,
  follow,
  PERSONAL,
  settle,
  signedIn,
  until,
} from "./engineKeyRotation.testFixtures";

afterEach(cleanUp);

describe("bindEngineKeyRotation", () => {
  test("an install whose user never got a new key sends nothing", async () => {
    const { engine } = follow();
    engine.emit(CONNECTED);
    await settle();
    expect(engine.sent).toEqual([]);
  });

  test("connecting rotates the personal organization after a removal elsewhere", async () => {
    const { engine } = follow();
    engine.local.keyEpochCount = 2;
    engine.emit(CONNECTED);
    await until(() => engine.rotations().length === 1);
    expect(engine.sent[0]).toMatchObject({
      actor: { kind: "enrolledDevice" },
      organizationId: PERSONAL,
      userId: ALICE,
    });
    expect(engine.sent[0]).not.toHaveProperty("includeAllMembers");

    // The same key needs no second look, however often the install reconnects.
    engine.emit({ ...CONNECTED, realtimeState: "disconnected" });
    engine.emit(CONNECTED);
    await settle();
    expect(engine.rotations()).toEqual([PERSONAL]);
  });

  test("a refused rotation is reported and tried again", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    engine.local.keyEpochCount = 2;
    engine.refuseNext(2);
    engine.emit(CONNECTED);
    await until(() => engine.rotations().length === 3);
    await settle();
    expect(engine.rotations()).toHaveLength(3);
    expect(errors).toHaveLength(2);
  });

  /** A check has failed once, and its retry is due in 20 ms. */
  async function followAfterFailure() {
    const followed = follow(20);
    const errors: unknown[] = [];
    followed.tearleads.logError = (message) => void errors.push(message);
    followed.engine.local.keyEpochCount = 2;
    followed.engine.refuseNext(1);
    followed.engine.emit(CONNECTED);
    await until(() => errors.length === 1);
    return followed;
  }

  test("a retry is not lost if its timer fires too early", async () => {
    const { engine } = await followAfterFailure();
    const now = performance.now.bind(performance);
    const clock = spyOn(performance, "now").mockImplementation(
      () => now() - 15,
    );
    cleanups.push(() => clock.mockRestore());
    await until(() => engine.rotations().length === 2);
  });

  test("a retry does not wait for a wall clock that was set back", async () => {
    const { engine } = await followAfterFailure();
    setSystemTime(Date.now() - 60 * 60_000);
    cleanups.push(() => setSystemTime());
    await settle();
    expect(engine.rotations()).toHaveLength(2);
  });

  for (const [change, signIn] of [
    ["the user signs out", null],
    ["the same user signs in again", ALICE],
    ["another user signs in", "bob"],
  ] as const) {
    const changeSignIn = ({ session }: Tearleads) => {
      session.logout();
      if (signIn === null) return;
      session.setContext({
        authToken: "another token",
        defaultOrganizationId: PERSONAL,
        isAuthenticated: true,
        organizationId: PERSONAL,
        userId: signIn,
      });
    };

    test(`a check sends nothing if ${change} while it reads`, async () => {
      const { engine, tearleads } = follow(1_000);
      const read = Promise.withResolvers<void>();
      engine.local.keyEpochCount = 2;
      engine.local.read = read.promise;
      engine.emit(CONNECTED);
      await until(() => engine.reads() === 1);
      changeSignIn(tearleads);
      read.resolve();
      await settle();
      expect(engine.rotations()).toEqual([]);
    });

    test(`a queued request is not sent if ${change}`, async () => {
      const { engine, tearleads } = follow(1_000);
      const errors: unknown[] = [];
      tearleads.logError = (message) => void errors.push(message);
      const earlier = Promise.withResolvers<void>();
      const ahead = enqueueClientWorkflow(engine.client, () => earlier.promise);
      engine.local.keyEpochCount = 2;
      engine.emit(CONNECTED);
      // Once for the check, and once for the request's actor.
      await until(() => engine.reads() === 2);
      await settle();
      changeSignIn(tearleads);
      earlier.resolve();
      await ahead;
      await settle();
      expect(engine.rotations()).toEqual([]);
      expect(errors).toEqual([]);
    });

    // The same user's retry still has to run.
    if (signIn === ALICE) continue;
    test(`a retry sends nothing if ${change} before it is due`, async () => {
      const { engine, tearleads } = await followAfterFailure();
      // The engine has not said yet that its user is gone.
      changeSignIn(tearleads);
      await settle();
      expect(engine.rotations()).toHaveLength(1);
    });
  }

  test("a removal that could not rotate is finished without a reconnect", async () => {
    const { engine, tearleads } = follow();
    engine.emit(CONNECTED);
    await settle();
    engine.local.keyEpochCount = 2;
    engine.refuseNext(1);
    const outcome = await removeEngineDevice(
      engine.client,
      tearleads,
      "phone",
      API_BASE_URL,
    );
    expect(outcome).toMatchObject({
      personalOrgRotated: false,
      status: "removed",
    });
    await until(() => engine.rotations().length === 2);
  });

  test("without root public keys nothing counts as checked", async () => {
    const { engine, tearleads } = follow();
    const { identity } = tearleads;
    engine.local.keyEpochCount = 2;
    Object.defineProperty(tearleads, "identity", {
      configurable: true,
      value: { ...identity, encapsulationKeyPair: null, signingKeyPair: null },
    });
    engine.emit(CONNECTED);
    await settle();
    expect(engine.sent).toEqual([]);

    Object.defineProperty(tearleads, "identity", {
      configurable: true,
      value: identity,
    });
    engine.emit({ ...CONNECTED, realtimeState: "disconnected" });
    engine.emit(CONNECTED);
    await until(() => engine.rotations().length === 1);
  });

  test("a host that binds to a connected engine asks for its status", async () => {
    const engine = createEngine();
    engine.local.keyEpochCount = 2;
    cleanups.push(
      bindEngineKeyRotation(engine.client, signedIn(), {
        apiBaseUrl: API_BASE_URL,
      }),
    );
    await until(() => engine.rotations().length === 1);
  });

  test("nothing runs after the host has let go", async () => {
    const { engine, unbind } = follow();
    unbind();
    expect(engine.listeners()).toBe(0);
    engine.local.keyEpochCount = 2;
    engine.emit(CONNECTED);
    await settle();
    expect(engine.sent).toEqual([]);
  });
});
