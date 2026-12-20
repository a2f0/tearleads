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
import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
} from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { enqueueClientWorkflow } from "../engineRemoteWorkflow";
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { bindEngineKeyRotation } from "./engineKeyRotation";

const API_BASE_URL = "https://api.example.test";
const PERSONAL = "org-own";
const ALICE = "alice";

const CONNECTED = {
  authenticated: true,
  lifecycle: "active",
  organizationMemberships: [],
  organizationMembershipsRevision: "r1",
  pendingAttachmentSyncs: [],
  pendingDocumentSyncs: [],
  pendingHttpRequestId: null,
  realtimeState: "acknowledged",
} as unknown as EngineWasmSyncStatus;

/** An engine that answers from `local` and records what it is asked to send. */
function createEngine() {
  const statusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const sent: Array<{
    readonly operation: string;
    readonly organizationId?: unknown;
  }> = [];
  const local = {
    keyEpochCount: 1,
    keyRotationMarked: false,
    read: Promise.resolve(),
    removal: "answered" as "answered" | "lost" | "refused",
    rotationStatus: "rotated",
  };
  let reads = 0;
  let refusals = 0;
  let status = CONNECTED;
  let nextId = 1;
  const answer = (command: EngineClientCommand) => {
    switch (command.method) {
      case "getDeviceEnrollment":
        return {
          enrollment: {
            keyEpochCount: local.keyEpochCount,
            keyRotationMarked: local.keyRotationMarked,
            status: "enrolled",
          },
          kind: "deviceEnrollment",
        };
      case "syncStatus":
        return { kind: "syncStatus", status };
      case "remoteAuthWorkflow":
      case "remoteOrgWorkflow": {
        const { input } = command;
        sent.push({ ...input });
        const refused =
          input.operation === "flushPersonalOrgRotation" && refusals > 0;
        if (refused) refusals -= 1;
        const unremoved =
          input.operation === "removeDevice" && local.removal !== "answered";
        const requestId = nextId++;
        const result = {
          kind: command.method,
          operation: input.operation,
          requestId,
          ...(refused
            ? { error: "conflict", ok: false, status: 409 }
            : unremoved
              ? {
                  error: "unavailable",
                  ok: false,
                  serverMayHaveCommitted: local.removal === "lost",
                  status: 503,
                }
              : { data: { status: local.rotationStatus }, ok: true }),
        };
        return {
          kind: "syncStatus",
          status: { ...status, effects: [], lastWorkflowResult: result },
        };
      }
      default:
        throw new Error(`unexpected command: ${command.method}`);
    }
  };
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "getDeviceEnrollment") {
        reads += 1;
        await local.read;
      }
      return answer(command);
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    client,
    emit(next: EngineWasmSyncStatus) {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    listeners: () => statusListeners.size,
    local,
    /** How often a check has asked for this install's own keys. */
    reads: () => reads,
    refuseNext(count: number) {
      refusals = count;
    },
    /** The organizations that a rotation was asked for, in order. */
    rotations: () =>
      sent
        .filter((input) => input.operation === "flushPersonalOrgRotation")
        .map((input) => input.organizationId),
    sent,
  };
}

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

  test("a removal whose answer was lost is followed up without a new key", async () => {
    const { engine, tearleads } = follow();
    engine.emit(CONNECTED);
    await settle();
    expect(engine.sent).toEqual([]);
    engine.local.keyRotationMarked = true;
    engine.local.removal = "lost";
    const outcome = await removeEngineDevice(
      engine.client,
      tearleads,
      "phone",
      API_BASE_URL,
    );
    expect(outcome).toMatchObject({
      mayBeRemoved: true,
      status: "unavailable",
    });
    await until(() => engine.rotations().length === 1);
  });

  test("a removal that did not reach the server is not followed up", async () => {
    const { engine, tearleads } = follow();
    engine.emit(CONNECTED);
    await settle();
    engine.local.keyRotationMarked = true;
    engine.local.removal = "refused";
    const outcome = await removeEngineDevice(
      engine.client,
      tearleads,
      "phone",
      API_BASE_URL,
    );
    expect(outcome).toMatchObject({
      mayBeRemoved: false,
      status: "unavailable",
    });
    await settle();
    expect(engine.rotations()).toEqual([]);
  });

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
    const earlier = Promise.withResolvers<void>();
    const ahead = enqueueClientWorkflow(engine.client, () => earlier.promise);
    engine.local.keyEpochCount = 2;
    engine.emit(CONNECTED);
    await until(() => engine.reads() === 2);
    await settle();
    unbind();
    earlier.resolve();
    await ahead;
    await settle();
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
