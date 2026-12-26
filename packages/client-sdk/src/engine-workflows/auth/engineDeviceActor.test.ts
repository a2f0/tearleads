import { afterEach, expect, test } from "bun:test";
import {
  createIdentitySeedPhrase,
  toFingerprint,
  type UserDeviceDescriptor,
} from "@tearleads/crypto";
import {
  createRootShell,
  SIGN_IN_API_BASE_URL,
  SIGN_IN_USER_ID,
} from "../../../test/helpers/client/signInTestEngine";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import {
  applySessionAndDropWorkerRootKeys,
  offerDeviceActor,
} from "./engineDeviceIdentityHelpers";
import {
  listEngineDevices,
  removeEngineDevice,
  renameEngineDevice,
  updateEngineDeviceDescriptor,
} from "./engineDevicesAndTwoFactor";
import {
  answerTestOpenIdentity,
  CONNECTED,
  cleanUp,
  cleanups,
  signedIn,
} from "./engineKeyRotation.testFixtures";
import { subscribeToDeviceRemovals } from "./engineKeyRotationRemovals";
import {
  approveEngineDevicePairing,
  inspectEngineDevicePairing,
  recoverEngineWithSeedPhrase,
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

test("queued device call and concurrent listDevices do not reopen root keys after recovery closes them", async () => {
  const methods: string[] = [];
  let hasOpenRoot = false;
  let requestId = 1;
  let renameCount = 0;
  const recoveryStarted = Promise.withResolvers<void>();
  const releaseRecovery = Promise.withResolvers<void>();
  const closeSeen = Promise.withResolvers<void>();
  const client = {
    async dispatch(command: EngineClientCommand) {
      methods.push(command.method);
      if (command.method === "openIdentity") {
        hasOpenRoot = true;
        return answerTestOpenIdentity(command);
      }
      if (command.method === "closeIdentity") {
        hasOpenRoot = false;
        closeSeen.resolve();
        return { kind: "identityClosed" as const };
      }
      if (command.method === "syncStatus" || command.method === "syncStart") {
        return { kind: "syncStatus" as const, status: CONNECTED };
      }
      if (command.method !== "remoteAuthWorkflow") {
        throw new Error(`unexpected command: ${command.method}`);
      }
      const { input } = command;
      if (input.operation === "recoverWithSeedPhrase") {
        recoveryStarted.resolve();
        await releaseRecovery.promise;
        return {
          kind: "syncStatus" as const,
          status: {
            ...CONNECTED,
            effects: [],
            lastWorkflowResult: {
              data: {
                deviceId: "device-recovered",
                rootSigningKeyFingerprint: input.expectedRootFingerprint,
                status: "recovered",
                token: "tok-recovered",
                userId: SIGN_IN_USER_ID,
              },
              kind: "remoteAuthWorkflow" as const,
              ok: true as const,
              operation: "recoverWithSeedPhrase",
              requestId: requestId++,
            },
          },
        };
      }
      if (input.operation === "renameDevice") {
        renameCount += 1;
        if (renameCount === 2) {
          // Simulate the queued rename reaching the engine after recovery's closeIdentity.
          await closeSeen.promise;
        }
      }
      if (!hasOpenRoot) {
        throw new Error(
          `${input.operation} requires an open root identity (open root identity is required)`,
        );
      }
      return {
        kind: "syncStatus" as const,
        status: {
          ...CONNECTED,
          effects: [],
          lastWorkflowResult: {
            data: input.operation === "listDevices" ? { devices: [] } : {},
            kind: "remoteAuthWorkflow" as const,
            ok: true as const,
            operation: input.operation,
            requestId: requestId++,
          },
        },
      };
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;

  const tearleads = await createRootShell({ engine: client });
  cleanups.push(() => tearleads.dispose());
  const seedPhrase = createIdentitySeedPhrase();
  await tearleads.identity.importSeedPhrase(seedPhrase);
  const rootIdentity = tearleads.identity.rootIdentity;
  if (!rootIdentity) throw new Error("expected imported rootIdentity");
  tearleads.session.setContext({
    authToken: "tok-0",
    defaultOrganizationId: "org-own",
    isAuthenticated: true,
    organizationId: "org-own",
    userId: SIGN_IN_USER_ID,
  });

  // Prime openIdentity so the tracker starts open, then start recovery and
  // queue a rename behind it while recovery holds the exclusive workflow lane.
  expect(
    (await renameEngineDevice(client, tearleads, "phone", "Old")).status,
  ).toBe("renamed");
  const pendingRecovery = recoverEngineWithSeedPhrase(
    client,
    tearleads,
    SIGN_IN_API_BASE_URL,
    { rootIdentity, seedPhrase },
  );
  await recoveryStarted.promise;
  const pendingRename = renameEngineDevice(client, tearleads, "phone", "New");
  const pendingList = listEngineDevices(client, tearleads);
  releaseRecovery.resolve();

  const [recoveryOutcome, renameOutcome] = await Promise.all([
    pendingRecovery,
    pendingRename,
  ]);
  await pendingList.catch(() => undefined);
  expect(recoveryOutcome.status).toBe("recovered");
  expect(renameOutcome.status).toBe("unavailable");
  const lastCloseIndex = methods.lastIndexOf("closeIdentity");
  expect(lastCloseIndex).toBeGreaterThan(-1);
  expect(methods.slice(lastCloseIndex + 1)).not.toContain("openIdentity");
  expect(hasOpenRoot).toBe(false);
});
