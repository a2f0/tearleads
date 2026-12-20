import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
} from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { Tearleads } from "../../Tearleads";
import { enqueueClientWorkflow } from "../engineRemoteWorkflow";
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { bindEngineKeyRotation } from "./engineKeyRotation";
import { CONNECTED, createEngine } from "./engineKeyRotation.testFixtures";

const API_BASE_URL = "https://api.example.test";
const PERSONAL = "org-own";
const ALICE = "alice";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function signedIn() {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
  });
  tearleads.session.setContext({
    authToken: "token",
    defaultOrganizationId: PERSONAL,
    isAuthenticated: true,
    organizationId: PERSONAL,
    userId: ALICE,
  });
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}

function follow(intervalMs = 5) {
  const engine = createEngine();
  const tearleads = signedIn();
  const unbind = bindEngineKeyRotation(engine.client, tearleads, {
    apiBaseUrl: API_BASE_URL,
    timing: {
      maxQuietWaitMs: intervalMs,
      maxRetryMs: intervalMs,
      minIntervalMs: intervalMs,
    },
  });
  cleanups.push(unbind);
  return { engine, tearleads, unbind };
}

/** Lets every check that can start by now run to its end. */
const settle = () => Bun.sleep(40);

async function until(done: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(1);
  }
}

/** Starts a rotation whose request waits behind another workflow. */
async function queueRotation(engine: ReturnType<typeof createEngine>) {
  const earlier = Promise.withResolvers<void>();
  const ahead = enqueueClientWorkflow(engine.client, () => earlier.promise);
  engine.local.keyEpochCount = 2;
  engine.emit(CONNECTED);
  // Once for the check, and once for the request's actor.
  await until(() => engine.reads() === 2);
  await settle();
  return async () => {
    earlier.resolve();
    await ahead;
    await settle();
  };
}

/** The page waits for half a minute for a workflow, which a test cannot. */
function cutLongWaitsShort(): void {
  const wait = setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(
      (run: () => void, ms = 0) => wait(run, ms > 25_000 ? 1 : ms),
      { __promisify__: wait.__promisify__ },
    ),
  );
  cleanups.push(() => clock.mockRestore());
}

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

  test("a key that a renewed session brings is found without a reconnect", async () => {
    const { engine } = follow();
    engine.emit(CONNECTED);
    await settle();
    expect(engine.rotations()).toEqual([]);
    engine.emit({ ...CONNECTED, sessionStanding: "renewing" });
    engine.local.keyEpochCount = 2;
    engine.emit({ ...CONNECTED, sessionStanding: "usable" });
    await until(() => engine.rotations().length === 1);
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

  const signInAs = ({ session }: Tearleads, userId: string) =>
    session.setContext({
      authToken: "another token",
      defaultOrganizationId: PERSONAL,
      isAuthenticated: true,
      organizationId: PERSONAL,
      userId,
    });

  test("a check that a new sign-in of its user interrupts runs again", async () => {
    const { engine, tearleads } = follow();
    const read = Promise.withResolvers<void>();
    engine.local.keyEpochCount = 2;
    engine.local.read = read.promise;
    engine.emit(CONNECTED);
    await until(() => engine.reads() === 1);
    // No sign-out comes first, and the engine reports no lost connection.
    signInAs(tearleads, ALICE);
    read.resolve();
    await until(() => engine.rotations().length === 1);
    await settle();
    expect(engine.rotations()).toHaveLength(1);
    expect(engine.reads()).toBeGreaterThan(2);
  });

  test("a key that a new sign-in brings is not missed by the check before it", async () => {
    const { engine, tearleads } = follow();
    const read = Promise.withResolvers<void>();
    engine.local.read = read.promise;
    engine.emit(CONNECTED);
    await until(() => engine.reads() === 1);
    signInAs(tearleads, ALICE);
    read.resolve();
    // The check has its answer by now: no new key.
    await read.promise;
    engine.local.keyEpochCount = 2;
    await until(() => engine.rotations().length === 1);
  });

  for (const [change, signIn] of [
    ["the user signs out", null],
    ["the same user signs in again", ALICE],
    ["another user signs in", "bob"],
  ] as const) {
    const changeSignIn = (tearleads: Tearleads) => {
      tearleads.session.logout();
      if (signIn !== null) signInAs(tearleads, signIn);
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
      const letItRun = await queueRotation(engine);
      changeSignIn(tearleads);
      await letItRun();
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

  for (const [removal, what, mayBeRemoved] of [
    ["lost", "whose answer was lost is followed up without a new key", true],
    ["hanging", "that the page stops waiting for is followed up", true],
    ["refused", "that did not reach the server is not followed up", false],
  ] as const) {
    test(`a removal ${what}`, async () => {
      const { engine, tearleads } = follow();
      engine.emit(CONNECTED);
      await settle();
      expect(engine.sent).toEqual([]);
      engine.local.keyRotationMarked = true;
      engine.local.removal = removal;
      if (removal === "hanging") cutLongWaitsShort();
      const outcome = await removeEngineDevice(
        engine.client,
        tearleads,
        "phone",
        API_BASE_URL,
      );
      expect(outcome).toMatchObject({ mayBeRemoved, status: "unavailable" });
      if (mayBeRemoved) await until(() => engine.rotations().length === 1);
      await settle();
      expect(engine.rotations()).toHaveLength(mayBeRemoved ? 1 : 0);
    });
  }

  test("a rotation that may still arrive is asked about until it is settled", async () => {
    const { engine, tearleads } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    engine.local.keyRotationMarked = true;
    engine.local.rotationStatus = "unanswered";
    engine.emit(CONNECTED);
    await until(() => engine.rotations().length === 3);
    engine.local.rotationStatus = "none";
    engine.local.keyRotationMarked = false;
    await settle();
    const asked = engine.rotations().length;
    engine.emit({ ...CONNECTED, realtimeState: "disconnected" });
    engine.emit(CONNECTED);
    await settle();
    expect(engine.rotations()).toHaveLength(asked);
    expect(errors).toEqual([]);
  });

  test("a marked rotation is checked again although its key was checked", async () => {
    const { engine } = follow();
    engine.local.keyEpochCount = 2;
    engine.emit(CONNECTED);
    await until(() => engine.rotations().length === 1);
    engine.local.keyRotationMarked = true;
    engine.emit({ ...CONNECTED, realtimeState: "disconnected" });
    engine.emit(CONNECTED);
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

  test("a check sends nothing if the host lets go while it reads", async () => {
    const { engine, tearleads, unbind } = follow();
    const errors: unknown[] = [];
    tearleads.logError = (message) => void errors.push(message);
    const read = Promise.withResolvers<void>();
    engine.local.keyEpochCount = 2;
    engine.local.read = read.promise;
    engine.emit(CONNECTED);
    await until(() => engine.reads() === 1);
    unbind();
    read.resolve();
    await settle();
    expect(engine.rotations()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a queued request is not sent once the host has let go", async () => {
    const { engine, unbind } = follow();
    const letItRun = await queueRotation(engine);
    unbind();
    await letItRun();
    expect(engine.rotations()).toEqual([]);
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
