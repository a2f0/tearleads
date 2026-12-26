import { afterEach, expect, test } from "bun:test";
import { toFingerprint, type UserDeviceDescriptor } from "@tearleads/crypto";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import {
  applySessionAndDropWorkerRootKeys,
  offerDeviceActor,
} from "./engineDeviceIdentityHelpers";
import {
  removeEngineDevice,
  renameEngineDevice,
  updateEngineDeviceDescriptor,
} from "./engineDevicesAndTwoFactor";
import {
  answerTestOpenIdentity,
  CONNECTED,
  cleanUp,
  signedIn,
} from "./engineKeyRotation.testFixtures";
import { subscribeToDeviceRemovals } from "./engineKeyRotationRemovals";
import {
  approveEngineDevicePairing,
  inspectEngineDevicePairing,
} from "./enginePairingAndDevices";

afterEach(cleanUp);

const REMOVED = "this device was removed from the user's devices";
const CANDIDATE = {
  commitmentHex: "c0",
  descriptor: { os: null, platform: "web" },
  deviceId: "tablet",
  expiresAt: "2026-06-01T00:10:00.000Z",
  pairingId: "pairing",
  sasCode: "123456",
} as const;

/** An engine that refuses these changes, as if this install's device was removed. */
function createEngine(refuses: (operation: string) => boolean) {
  const asked: Array<{
    readonly actor: unknown;
    readonly descriptor?: unknown;
    readonly operation: string;
  }> = [];
  let openedCount = 0;
  let requestId = 0;
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "openIdentity") {
        openedCount += 1;
        return answerTestOpenIdentity(command);
      }
      if (
        command.method !== "remoteAuthWorkflow" &&
        command.method !== "remoteOrgWorkflow"
      ) {
        throw new Error(`unexpected command: ${command.method}`);
      }
      const { operation } = command.input;
      const isInspection = operation === "inspectDevicePairing";
      if ("actor" in command.input) {
        const { actor } = command.input;
        asked.push({
          actor,
          operation,
          ...("descriptor" in command.input
            ? { descriptor: command.input.descriptor }
            : {}),
        });
      }
      requestId += 1;
      return {
        kind: "syncStatus",
        status: {
          ...CONNECTED,
          effects: [],
          lastWorkflowResult: {
            kind: command.method,
            operation,
            requestId,
            ...(refuses(operation) && !isInspection
              ? { error: REMOVED, errorCode: "device_removed", ok: false }
              : { data: isInspection ? CANDIDATE : {}, ok: true }),
          },
        },
      };
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return { asked, client, openedCount: () => openedCount };
}

async function changeDevices(client: EngineClient) {
  const tearleads = signedIn();
  const inspected = await inspectEngineDevicePairing(client, "token");
  if (inspected.status !== "ready") throw new Error(inspected.status);
  return [
    await renameEngineDevice(client, tearleads, "phone", "Phone"),
    await updateEngineDeviceDescriptor(client, tearleads, "phone", null),
    await approveEngineDevicePairing(client, tearleads, inspected.candidate),
    await removeEngineDevice(client, tearleads, "phone"),
  ];
}

test("the page opens the root identity once and names it by fingerprint for device changes", async () => {
  // This engine is asked for openIdentity once plus the changes, never for enrollment.
  const { asked, client, openedCount } = createEngine(() => false);
  const outcomes = await changeDevices(client);
  expect(outcomes.map(({ status }) => status)).toEqual([
    "renamed",
    "updated",
    "approved",
    "removed",
  ]);
  expect(openedCount()).toBe(1);
  expect(asked.map(({ operation }) => operation)).toEqual([
    "renameDevice",
    "updateDeviceDescriptor",
    "approveDevicePairing",
    "removeDevice",
  ]);
  for (const { actor } of asked) {
    expect(actor).toEqual({
      kind: "root",
      rootSigningKeyFingerprint: expect.any(String),
    });
  }
});

test("a refusal by the engine is shown, and nothing is tried after it", async () => {
  const { asked, client } = createEngine(() => true);
  for (const outcome of await changeDevices(client)) {
    expect(outcome).toMatchObject({ reason: REMOVED, status: "unavailable" });
  }
  expect(asked).toHaveLength(4);
});

async function approveAs(
  descriptor: UserDeviceDescriptor | null | undefined,
  refuses: (operation: string) => boolean = () => false,
) {
  const { asked, client } = createEngine(refuses);
  const inspected = await inspectEngineDevicePairing(client, "token");
  if (inspected.status !== "ready") throw new Error(inspected.status);
  const outcome = await approveEngineDevicePairing(
    client,
    signedIn(),
    inspected.candidate,
    { descriptor },
  );
  return {
    asked: asked.map(({ actor: _, ...change }) => change),
    outcome,
  };
}

const ADDED = { operation: "approveDevicePairing" };

test("a descriptor that the approver corrects is written once the device is added", async () => {
  for (const descriptor of [
    { os: null, platform: "android" },
    { os: "iOS 19", platform: "web" },
    null,
  ] as const) {
    expect(await approveAs(descriptor)).toEqual({
      asked: [
        ADDED,
        {
          descriptor: descriptor && {
            platform: descriptor.platform,
            ...(descriptor.os ? { os: descriptor.os } : {}),
          },
          operation: "updateDeviceDescriptor",
        },
      ],
      outcome: { deviceId: CANDIDATE.deviceId, status: "approved" },
    });
  }
});

test("a descriptor that the approver leaves as it was reported is not written again", async () => {
  for (const descriptor of [CANDIDATE.descriptor, undefined]) {
    expect((await approveAs(descriptor)).asked).toEqual([ADDED]);
  }
});

test("a correction that the engine refuses is told, and the device stays approved", async () => {
  const refuses = (operation: string) => operation !== ADDED.operation;
  expect(
    (await approveAs({ os: null, platform: "android" }, refuses)).outcome,
  ).toEqual({
    descriptorError: REMOVED,
    deviceId: CANDIDATE.deviceId,
    status: "approved",
  });
});

test("removeEngineDevice distinguishes lost, timed-out, refused, and missing removals", async () => {
  const runCase = async (
    dispatch: (command: EngineClientCommand) => Promise<unknown>,
  ) => {
    const client = {
      dispatch: async (command: EngineClientCommand) => {
        if (command.method === "openIdentity") {
          return answerTestOpenIdentity(command);
        }
        return dispatch(command);
      },
      onSyncStatus: () => () => {},
    } as unknown as EngineClient;
    let notified = 0;
    const unsubscribe = subscribeToDeviceRemovals(client, () => {
      notified += 1;
    });
    try {
      const outcome = await removeEngineDevice(client, signedIn(), "phone");
      return { notified, outcome };
    } finally {
      unsubscribe();
    }
  };

  // Timeout: removal may have reached the server; report to shared-org followers.
  expect(
    await runCase(async () => {
      throw new WorkflowTimeoutError("remoteAuthWorkflow:removeDevice", 1_000);
    }),
  ).toMatchObject({
    notified: 1,
    outcome: { mayBeRemoved: true, status: "unavailable" },
  });

  // Network drop after PUT: serverMayHaveCommitted=true reports mayBeRemoved=true.
  expect(
    await runCase(async () => ({
      kind: "syncStatus",
      status: {
        ...CONNECTED,
        effects: [],
        lastWorkflowResult: {
          error: "connection reset",
          kind: "remoteAuthWorkflow",
          ok: false,
          operation: "removeDevice",
          requestId: 1,
          serverMayHaveCommitted: true,
        },
      },
    })),
  ).toMatchObject({
    notified: 1,
    outcome: { mayBeRemoved: true, status: "unavailable" },
  });

  // Clear 403 refusal: serverMayHaveCommitted=false, no shared-org notification.
  expect(
    await runCase(async () => ({
      kind: "syncStatus",
      status: {
        ...CONNECTED,
        effects: [],
        lastWorkflowResult: {
          error: "forbidden",
          kind: "remoteAuthWorkflow",
          ok: false,
          operation: "removeDevice",
          requestId: 2,
          status: 403,
        },
      },
    })),
  ).toMatchObject({
    notified: 0,
    outcome: { mayBeRemoved: false, status: "unavailable" },
  });

  // 404: device already inactive, no shared-org notification.
  expect(
    await runCase(async () => ({
      kind: "syncStatus",
      status: {
        ...CONNECTED,
        effects: [],
        lastWorkflowResult: {
          error: "not found",
          kind: "remoteAuthWorkflow",
          ok: false,
          operation: "removeDevice",
          requestId: 3,
          status: 404,
        },
      },
    })),
  ).toEqual({
    notified: 0,
    outcome: { status: "not_active" },
  });
});

test("offerDeviceActor derives root fingerprint when shell omits signingFingerprint", async () => {
  const tearleads = signedIn();
  const { encapsulationKeyPair, signingKeyPair } = tearleads.identity;
  if (!signingKeyPair) throw new Error("expected signingKeyPair");
  const expectedFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const actor = await offerDeviceActor({
    encapsulationKeyPair,
    signingFingerprint: null,
    signingKeyPair,
  });
  expect(actor).toEqual({
    kind: "root",
    rootSigningKeyFingerprint: expectedFingerprint,
  });
});

test("applySessionAndDropWorkerRootKeys forces closeIdentity even when session apply fails", async () => {
  const methods: string[] = [];
  const client = {
    async dispatch(command: EngineClientCommand) {
      methods.push(command.method);
      if (command.method === "closeIdentity") {
        return { kind: "identityClosed" as const };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  } as unknown as EngineClient;
  const tearleads = signedIn();
  expect(await applySessionAndDropWorkerRootKeys(client, tearleads, {})).toBe(
    false,
  );
  expect(methods).toEqual(["closeIdentity"]);
});
