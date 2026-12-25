import { describe, expect, test } from "bun:test";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import {
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient, EngineClientCommand } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { runWithPolicy } from "../engineRemoteWorkflow";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import { resolveEngineOrgSigner } from "./engineOrgSigner";

const API = "https://api.example.test";
const USER = "user-1";
const root = generateSigningSeedAndKeyPair();
const device = generateSigningSeedAndKeyPair();
const rootFingerprint = await toFingerprint(root.signingPublicKey);
const deviceFingerprint = await toFingerprint(device.signingPublicKey);

function enrollmentOf(
  status: EngineDeviceEnrollmentSummary["status"],
  chainVersion = 2,
): EngineDeviceEnrollmentSummary {
  return {
    chainStateHash: "c".repeat(64),
    chainVersion,
    deviceId: "laptop-1",
    encapsulationPublicKey: "",
    identityTrustDomain: API,
    keyEpochCount: 1,
    signingPublicKey: bytesToBase64(device.signingPublicKey),
    status,
    updatedAt: "2026-01-01T00:00:00.000Z",
    userId: USER,
  };
}

function engineWith(
  dispatch: (command: EngineClientCommand) => unknown,
): EngineClient {
  return {
    dispatch: async (command: EngineClientCommand) => dispatch(command),
    onSyncStatus: () => () => undefined,
  } as unknown as EngineClient;
}

function resolveWith(
  enrollment: EngineDeviceEnrollmentSummary | null,
  signingKeyPair: typeof root | null,
) {
  return resolveEngineOrgSigner({
    apiBaseUrl: API,
    client: engineWith(() => ({ enrollment, kind: "deviceEnrollment" })),
    crypto: { signingFingerprint: rootFingerprint, signingKeyPair },
    rootFingerprint,
    userId: USER,
  });
}

describe("resolveEngineOrgSigner", () => {
  test("the enrolled device signs, with or without the root key on the page", async () => {
    for (const signingKeyPair of [root, null]) {
      const signer = await resolveWith(
        enrollmentOf("enrolled"),
        signingKeyPair,
      );
      expect(signer).toEqual({
        credentials: {
          deviceId: "laptop-1",
          keyTag: `enrolled:laptop-1:2:${"c".repeat(64)}:1`,
          mode: "enrolled",
        },
        deviceId: "laptop-1",
        fingerprint: deviceFingerprint,
        publicKeyBase64: bytesToBase64(device.signingPublicKey),
      });
    }
  });

  test("the root key signs only where no device was ever enrolled", async () => {
    for (const enrollment of [null, enrollmentOf("pending", 0)]) {
      expect(await resolveWith(enrollment, root)).toMatchObject({
        deviceId: null,
        fingerprint: rootFingerprint,
      });
      expect(await resolveWith(enrollment, null)).toBeNull();
    }
  });

  test("the root key does not stand in for a removed device or a failed lookup", async () => {
    await expect(resolveWith(enrollmentOf("removed"), root)).rejects.toThrow(
      "This device was removed",
    );
    // The enrollment that takes the place of a removed device is not finished.
    await expect(resolveWith(enrollmentOf("pending"), root)).rejects.toThrow(
      "This device is not enrolled yet",
    );
    const input = {
      apiBaseUrl: API,
      client: engineWith(() => ({ kind: "closed" })),
      crypto: { signingFingerprint: rootFingerprint, signingKeyPair: root },
      rootFingerprint,
      userId: USER,
    };
    await expect(resolveEngineOrgSigner(input)).rejects.toThrow(
      "The device enrollment could not be read.",
    );
    expect(
      await resolveEngineOrgSigner({ ...input, apiBaseUrl: undefined }),
    ).toBeNull();
  });
});

const rootCrypto = {
  signingFingerprint: rootFingerprint,
  signingKeyPair: root,
};
const tearleads = {
  identity: rootCrypto,
  runtime: { input: () => ({ auth: { userId: USER }, crypto: rootCrypto }) },
  session: { userId: USER },
} as unknown as Tearleads;

test("a failed enrollment lookup is not reported as nothing pending", async () => {
  const asked: string[] = [];
  const actionsAfter = (lookup: () => unknown) =>
    createEnginePolicyJournalActions(
      engineWith((command) => {
        if (command.method === "getDeviceEnrollment") return lookup();
        asked.push(command.method);
        return { kind: "policyJournalStatus", status: { status: "empty" } };
      }),
      tearleads,
      API,
    );
  const failures = [
    () => {
      throw new Error("the engine is busy");
    },
    () => ({ kind: "closed" }),
  ];
  for (const failure of failures) {
    await expect(
      actionsAfter(failure).readPendingPolicyMutation("org-1"),
    ).rejects.toThrow();
  }
  expect(asked).toEqual([]);

  // A removed device signs nothing more, but the root key's journal remains.
  expect(
    await actionsAfter(() => ({
      enrollment: enrollmentOf("removed"),
      kind: "deviceEnrollment",
    })).readPendingPolicyMutation("org-1"),
  ).toBeNull();
  expect(asked).toEqual(["getPolicyJournalStatus"]);
});

test("a commit that the root key left unfinished is still found and dropped after the device signs", async () => {
  const asked: string[] = [];
  const discarded: unknown[] = [];
  const actions = createEnginePolicyJournalActions(
    engineWith((command) => {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: enrollmentOf("enrolled"),
          kind: "deviceEnrollment",
        };
      }
      if (command.method === "getPolicyJournalStatus") {
        const { deviceSigner, signingFingerprint } = command.scope;
        asked.push(deviceSigner ? "device" : "root");
        return {
          kind: "policyJournalStatus",
          status:
            signingFingerprint === rootFingerprint
              ? { reason: "format", recordId: "rec-1", status: "unreadable" }
              : { status: "empty" },
        };
      }
      if (command.method === "discardUnreadablePolicyJournal") {
        discarded.push(command.params);
        return { discarded: true, kind: "policyJournalDiscarded" };
      }
      throw new Error(`unexpected command: ${command.method}`);
    }),
    tearleads,
    API,
  );
  await expect(actions.readPendingPolicyMutation("org-1")).rejects.toThrow();
  expect(asked).toEqual(["device", "root"]);
  expect(
    await actions.discardUnreadablePolicyMutation({
      acknowledgeUnknownOutcome: true,
      organizationId: "org-1",
      recordId: "rec-1",
    }),
  ).toBe(true);
  expect(discarded).toEqual([
    {
      acknowledgeUnknownOutcome: true,
      expectedRecordId: "rec-1",
      scope: {
        identityTrustDomain: API,
        organizationId: "org-1",
        signingFingerprint: rootFingerprint,
        userId: USER,
      },
      signingPublicKeyBase64: bytesToBase64(root.signingPublicKey),
    },
  ]);
});

test("with a commit pending in each journal, the device's comes first and hides neither", async () => {
  const pending = new Map([
    [deviceFingerprint, "device-record"],
    [rootFingerprint, "root-record"],
  ]);
  const actions = createEnginePolicyJournalActions(
    engineWith((command) => {
      if (command.method === "getPolicyJournalStatus") {
        const recordId = pending.get(command.scope.signingFingerprint);
        return {
          kind: "policyJournalStatus",
          status: recordId
            ? { reason: "format", recordId, status: "unreadable" }
            : { status: "empty" },
        };
      }
      if (command.method === "discardUnreadablePolicyJournal") {
        const { expectedRecordId, scope } = command.params;
        const discarded =
          pending.get(scope.signingFingerprint) === expectedRecordId &&
          pending.delete(scope.signingFingerprint);
        return { discarded, kind: "policyJournalDiscarded" };
      }
      return { enrollment: enrollmentOf("enrolled"), kind: "deviceEnrollment" };
    }),
    tearleads,
    API,
  );
  for (const recordId of ["device-record", "root-record"]) {
    await expect(
      actions.readPendingPolicyMutation("org-1"),
    ).rejects.toMatchObject({ recordId });
    expect(
      await actions.discardUnreadablePolicyMutation({
        acknowledgeUnknownOutcome: true,
        organizationId: "org-1",
        recordId,
      }),
    ).toBe(true);
  }
  expect(await actions.readPendingPolicyMutation("org-1")).toBeNull();
});

test("a change that is still under way is not shown as a saved one", async () => {
  let status: object = {
    reason: "format",
    recordId: "rec-1",
    status: "unreadable",
  };
  const client = engineWith((command) =>
    command.method === "getPolicyJournalStatus"
      ? { kind: "policyJournalStatus", status }
      : { enrollment: enrollmentOf("enrolled"), kind: "deviceEnrollment" },
  );
  const answered = Promise.withResolvers<void>();
  const share = runWithPolicy(
    client,
    {
      input: { operation: "setGrant" },
      method: "remoteOrgWorkflow",
    } as unknown as EngineClientCommand,
    () => answered.promise,
  );
  const actions = createEnginePolicyJournalActions(client, tearleads, API);
  const shown = actions.readPendingPolicyMutation("org-1");
  await Bun.sleep(5);
  status = { status: "empty" };
  answered.resolve();
  await share;
  expect(await shown).toBeNull();
});

describe("a commit that the root key left unfinished", () => {
  const mutation = { groupId: "group-1", kind: "group-create", request: {} };

  /** Records which key's journal each action names. */
  function actionsOn(status: EngineDeviceEnrollmentSummary["status"]) {
    const used: string[] = [];
    const actions = createEnginePolicyJournalActions(
      engineWith((command) => {
        switch (command.method) {
          case "getDeviceEnrollment":
            return {
              enrollment: enrollmentOf(status),
              kind: "deviceEnrollment",
            };
          case "getPolicyJournalStatus":
            return {
              kind: "policyJournalStatus",
              status:
                command.scope.signingFingerprint === rootFingerprint
                  ? { mutation, status: "pending" }
                  : { status: "empty" },
            };
          case "abandonPolicyJournal":
            used.push(`abandon:${command.params.scope.signingFingerprint}`);
            return { abandoned: true, kind: "policyJournalAbandoned" };
          case "remoteOrgWorkflow":
            if (command.input.operation === "policyJournalRecover") {
              used.push(`retry:${command.input.scope.signingFingerprint}`);
            }
            throw new Error("the retry was sent");
          default:
            return { kind: "other" };
        }
      }),
      {
        ...tearleads,
        session: { captureSignIn: () => () => true, userId: USER },
      } as unknown as Tearleads,
      API,
    );
    const abandon = () =>
      actions.abandonPendingPolicyMutation({
        acknowledgeUnknownOutcome: true,
        mutation: mutation as never,
        organizationId: "org-1",
      });
    return { abandon, retry: actions.retryPendingPolicyMutation, used };
  }

  test("can be retried or abandoned once the device signs", async () => {
    const { abandon, retry, used } = actionsOn("enrolled");
    await expect(retry("org-1")).rejects.toThrow("the retry was sent");
    expect(await abandon()).toBe(true);
    expect(used).toEqual([
      `retry:${rootFingerprint}`,
      `abandon:${rootFingerprint}`,
    ]);
  });

  for (const [status, reason] of [
    ["removed", "This device was removed"],
    ["pending", "This device is not enrolled yet"],
  ] as const) {
    test(`can be abandoned but not sent while the device is ${status}`, async () => {
      const { abandon, retry, used } = actionsOn(status);
      await expect(retry("org-1")).rejects.toThrow(reason);
      expect(await abandon()).toBe(true);
      expect(used).toEqual([`abandon:${rootFingerprint}`]);
    });
  }
});
