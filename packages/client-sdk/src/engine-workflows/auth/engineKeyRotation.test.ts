import { afterEach, describe, expect, test } from "bun:test";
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
import { removeEngineDevice } from "./engineDevicesAndTwoFactor";
import { bindEngineKeyRotation } from "./engineKeyRotation";

const API_BASE_URL = "https://api.example.test";
const PERSONAL = "org-own";
const TEAM = "org-team";
const ALICE = "alice";
const BOB = "bob";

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

const IN_A_TEAM = {
  ...CONNECTED,
  organizationMemberships: [
    {
      isPersonalOrganizationOwner: true,
      leaveRequestedAt: null,
      organizationId: PERSONAL,
      syncPaused: false,
    },
    {
      isPersonalOrganizationOwner: false,
      leaveRequestedAt: null,
      organizationId: TEAM,
      syncPaused: false,
    },
  ],
} as EngineWasmSyncStatus;

/** The install's own copy of the team's directory. */
function teamDirectory(admins: readonly string[], members: readonly string[]) {
  return {
    appliedCursor: "c1",
    directoryUsers: members.map((userId, sortOrder) => ({
      isPersonalOrganizationOwner: false,
      sortOrder,
      status: "active",
      userId,
    })),
    groupMembers: admins.map((userId, sortOrder) => ({
      groupId: "admins",
      role: "admin",
      sortOrder,
      userId,
    })),
    groups: [
      { groupId: "admins", isBuiltin: true, name: "Admins", sortOrder: 0 },
      { groupId: "members", isBuiltin: true, name: "Members", sortOrder: 1 },
    ],
    organizationId: TEAM,
    state: { cursor: "c1", memberGroupId: "members", updatedAt: "now" },
  };
}

/** An engine that answers from `local` and records what it is asked to send. */
function createEngine() {
  const statusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const feedListeners = new Set<() => void>();
  const sent: Array<{
    readonly operation: string;
    readonly organizationId?: unknown;
  }> = [];
  const local = {
    directory: teamDirectory([ALICE], [ALICE, BOB]),
    keyEpochCount: 1,
  };
  let refusals = 0;
  let status = CONNECTED;
  let nextId = 1;
  const answer = (command: EngineClientCommand) => {
    switch (command.method) {
      case "getDeviceEnrollment":
        return {
          enrollment: {
            keyEpochCount: local.keyEpochCount,
            status: "enrolled",
          },
          kind: "deviceEnrollment",
        };
      case "getOrgReadModel":
        return { kind: "orgReadModel", readModel: local.directory };
      case "syncStatus":
        return { kind: "syncStatus", status };
      case "remoteAuthWorkflow":
      case "remoteOrgWorkflow": {
        const { input } = command;
        sent.push({ ...input });
        const refused =
          input.operation === "flushPersonalOrgRotation" && refusals > 0;
        if (refused) refusals -= 1;
        const requestId = nextId++;
        const result = {
          kind: command.method,
          operation: input.operation,
          requestId,
          ...(refused
            ? { error: "conflict", ok: false, status: 409 }
            : { data: { status: "rotated" }, ok: true }),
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
    dispatch: async (command: EngineClientCommand) => answer(command),
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribe(_slice: string, listener: () => void) {
      feedListeners.add(listener);
      return () => feedListeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    changeFeed() {
      for (const listener of feedListeners) listener();
    },
    client,
    emit(next: EngineWasmSyncStatus) {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    listeners: () => statusListeners.size + feedListeners.size,
    local,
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
      feedIntervalMs: intervalMs,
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

  test("an admin checks a shared organization on every connection", async () => {
    const { engine } = follow();
    engine.emit(IN_A_TEAM);
    await until(() => engine.rotations().length === 1);
    expect(engine.sent[0]).toMatchObject({
      includeAllMembers: true,
      organizationId: TEAM,
    });
    engine.emit({ ...IN_A_TEAM, realtimeState: "disconnected" });
    engine.emit(IN_A_TEAM);
    await until(() => engine.rotations().length === 2);
  });

  test.each([
    ["a member without the right to rotate", [BOB], [ALICE, BOB]],
    ["the only member, who never got a new key", [ALICE], [ALICE]],
  ])("%s sends nothing", async (_name, admins, members) => {
    const { engine } = follow();
    engine.local.directory = teamDirectory(admins, members);
    engine.emit(IN_A_TEAM);
    await settle();
    expect(engine.sent).toEqual([]);
  });

  test("a paused organization is left alone", async () => {
    const { engine } = follow();
    engine.emit({
      ...IN_A_TEAM,
      organizationMemberships: IN_A_TEAM.organizationMemberships?.map(
        (membership) => ({ ...membership, syncPaused: true }),
      ),
    } as EngineWasmSyncStatus);
    await settle();
    expect(engine.sent).toEqual([]);
  });

  test("the feed brings up an organization only when it has moved", async () => {
    const { engine } = follow();
    engine.emit(IN_A_TEAM);
    await until(() => engine.rotations().length === 1);
    engine.changeFeed();
    await settle();
    expect(engine.rotations()).toHaveLength(1);

    engine.local.directory = {
      ...engine.local.directory,
      appliedCursor: "c2",
    };
    engine.changeFeed();
    await until(() => engine.rotations().length === 2);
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
