import { afterEach, expect, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "../../engine";
import {
  removeEngineDevice,
  renameEngineDevice,
  updateEngineDeviceDescriptor,
} from "./engineDevicesAndTwoFactor";
import { CONNECTED, cleanUp, signedIn } from "./engineKeyRotation.testFixtures";
import {
  approveEngineDevicePairing,
  inspectEngineDevicePairing,
} from "./enginePairingAndDevices";

afterEach(cleanUp);

const REMOVED = "this device was removed from the user's devices";
const CANDIDATE = {
  commitmentHex: "c0",
  deviceId: "tablet",
  expiresAt: "2026-06-01T00:10:00.000Z",
  pairingId: "pairing",
  sasCode: "123456",
};

/** An engine that knows whether this install's device was removed. */
function createEngine(isRemoved: boolean) {
  const asked: Array<{ readonly actor: unknown; readonly operation: string }> =
    [];
  let requestId = 0;
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (
        command.method !== "remoteAuthWorkflow" &&
        command.method !== "remoteOrgWorkflow"
      ) {
        throw new Error(`unexpected command: ${command.method}`);
      }
      const { operation } = command.input;
      const isInspection = operation === "inspectDevicePairing";
      if ("actor" in command.input) {
        asked.push({ actor: command.input.actor, operation });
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
            ...(isRemoved && !isInspection
              ? { error: REMOVED, errorCode: "device_removed", ok: false }
              : { data: isInspection ? CANDIDATE : {}, ok: true }),
          },
        },
      };
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return { asked, client };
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

test("the page offers the root key it holds and leaves the choice to the engine", async () => {
  // This engine is asked for nothing but the changes, so not for the enrollment.
  const { asked, client } = createEngine(false);
  const outcomes = await changeDevices(client);
  expect(outcomes.map(({ status }) => status)).toEqual([
    "renamed",
    "updated",
    "approved",
    "removed",
  ]);
  expect(asked.map(({ operation }) => operation)).toEqual([
    "renameDevice",
    "updateDeviceDescriptor",
    "approveDevicePairing",
    "removeDevice",
    // The groups get a new key after a removal.
    "flushPersonalOrgRotation",
  ]);
  for (const { actor } of asked) {
    expect(actor).toMatchObject({
      kind: "root",
      signingSecretKeyBase64: expect.any(String),
    });
  }
});

test("a refusal by the engine is shown, and nothing is tried after it", async () => {
  const { asked, client } = createEngine(true);
  for (const outcome of await changeDevices(client)) {
    expect(outcome).toMatchObject({ reason: REMOVED, status: "unavailable" });
  }
  expect(asked).toHaveLength(4);
});
