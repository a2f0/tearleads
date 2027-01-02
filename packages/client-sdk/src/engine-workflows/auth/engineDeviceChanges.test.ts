import { afterEach, expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createRootShell } from "../../../test/helpers/client/signInTestEngine";
import type { EngineClient, EngineClientCommand } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  answerTestOpenIdentity,
  CONNECTED,
  cleanUp,
  cleanups,
  signedIn,
} from "./engineAuthWorkflow.testFixtures";
import {
  removeEngineDevice,
  renameEngineDevice,
  updateEngineDeviceDescriptor,
} from "./engineDevicesAndTwoFactor";
import {
  approveEngineDevicePairing,
  inspectEngineDevicePairing,
} from "./enginePairingAndDevices";

afterEach(cleanUp);

const CANDIDATE = {
  commitmentHex: "c0",
  deviceId: "tablet",
  expiresAt: "2026-06-01T00:10:00.000Z",
  pairingId: "pairing",
  sasCode: "123456",
};

/** An engine that makes every change, and lists what it was asked for. */
function createEngine() {
  const changes: Array<Readonly<Record<string, unknown>>> = [];
  let openedRoots = 0;
  let requestId = 0;
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "openIdentity") {
        openedRoots += 1;
        return answerTestOpenIdentity(command);
      }
      if (command.method !== "remoteAuthWorkflow") {
        throw new Error(`unexpected command: ${command.method}`);
      }
      const { operation } = command.input;
      const inspects = operation === "inspectDevicePairing";
      if (!inspects) changes.push({ ...command.input });
      requestId += 1;
      return {
        kind: "syncStatus",
        status: {
          ...CONNECTED,
          effects: [],
          lastWorkflowResult: {
            data: inspects ? CANDIDATE : {},
            kind: command.method,
            ok: true,
            operation,
            requestId,
          },
        },
      };
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return { changes, client, openedRoots: () => openedRoots };
}

/** Makes each kind of change to the devices once, as `tearleads`. */
async function changeDevices(tearleads: Tearleads) {
  const engine = createEngine();
  const { client } = engine;
  const inspected = await inspectEngineDevicePairing(client, "token");
  if (inspected.status !== "ready") throw new Error(inspected.status);
  const outcomes = [
    await renameEngineDevice(client, tearleads, "phone", "Phone"),
    await updateEngineDeviceDescriptor(client, tearleads, "phone", null),
    await removeEngineDevice(client, tearleads, "phone"),
    await approveEngineDevicePairing(client, tearleads, inspected.candidate, {
      label: "Tablet",
    }),
  ];
  return { ...engine, outcomes };
}

const CHANGES = [
  { newLabel: "Phone", operation: "renameDevice", targetDeviceId: "phone" },
  {
    descriptor: null,
    operation: "updateDeviceDescriptor",
    targetDeviceId: "phone",
  },
  {
    operation: "removeDevice",
    organizationId: "org-own",
    targetDeviceId: "phone",
  },
  {
    label: "Tablet",
    operation: "approveDevicePairing",
    pairingId: CANDIDATE.pairingId,
  },
];

test("a change names the account, its root keys and what is to change", async () => {
  const tearleads = signedIn();
  const { encapsulationKeyPair, signingKeyPair } = tearleads.identity;
  if (!encapsulationKeyPair || !signingKeyPair) throw new Error("no root keys");
  const rootSigningKeyFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const { changes, openedRoots } = await changeDevices(tearleads);
  expect(changes).toEqual(
    CHANGES.map((change) => ({
      ...change,
      actor: {
        kind: "root",
        rootSigningKeyFingerprint,
      },
      rootRecoveryPublicKeyBase64: bytesToBase64(
        encapsulationKeyPair.publicKey,
      ),
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
      userId: "alice",
    })),
  );
  expect(openedRoots()).toBe(1);
});

test("an install without the private root keys leaves the signing to its device", async () => {
  const tearleads = await createRootShell();
  cleanups.push(() => tearleads.dispose());
  const encapsulationPublicKey = new Uint8Array([1, 2]);
  const signingPublicKey = new Uint8Array([3, 4]);
  await tearleads.identity.setDeviceBackedIdentity({
    encapsulationPublicKey,
    signingFingerprint: await toFingerprint(signingPublicKey),
    signingPublicKey,
  });
  tearleads.session.setContext({
    authToken: "token",
    defaultOrganizationId: "org-own",
    isAuthenticated: true,
    userId: "alice",
  });
  const { changes, openedRoots } = await changeDevices(tearleads);
  expect(changes).toEqual(
    CHANGES.map((change) => ({
      ...change,
      actor: { kind: "enrolledDevice" },
      rootRecoveryPublicKeyBase64: bytesToBase64(encapsulationPublicKey),
      rootSigningPublicKeyBase64: bytesToBase64(signingPublicKey),
      userId: "alice",
    })),
  );
  expect(openedRoots()).toBe(0);
});

test.each([
  [
    "a user",
    (tearleads: Tearleads) => tearleads.session.setContext({ userId: null }),
  ],
  [
    "an identity",
    (tearleads: Tearleads) => {
      tearleads.identity.destroy();
      tearleads.session.setContext({ userId: "alice" });
    },
  ],
])("without %s nothing is asked", async (_, leave) => {
  const tearleads = signedIn();
  leave(tearleads);
  const { changes, outcomes } = await changeDevices(tearleads);
  expect(changes).toEqual([]);
  const managing = {
    reason: "Managing devices requires a signed-in identity.",
    status: "unavailable",
  };
  expect<unknown>(outcomes).toEqual([
    managing,
    managing,
    { ...managing, mayBeRemoved: undefined },
    {
      ...managing,
      reason: "Approving a device requires a signed-in identity.",
    },
  ]);
});
