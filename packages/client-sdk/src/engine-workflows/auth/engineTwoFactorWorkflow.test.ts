import { afterEach, describe, expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
} from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { answerTestOpenIdentity } from "./engineAuthWorkflow.testFixtures";
import {
  beginEngineTwoFactorSetup,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  getCachedEngineTwoFactorStatus,
  readCachedEngineTwoFactorStatus,
} from "./engineTwoFactorWorkflow";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function createShellWithRootKey() {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
    blobStoreFactory: () => createMemoryBlobStore(),
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
  });
  disposers.push(() => tearleads.dispose());
  return tearleads;
}

function createFakeClient(options: {
  readonly enableOk: boolean;
  readonly syncNowError?: Error | undefined;
}) {
  const dispatched: EngineClientCommand[] = [];
  const client = {
    async dispatch(command: EngineClientCommand) {
      dispatched.push(command);
      if (command.method === "openIdentity") {
        return answerTestOpenIdentity(command);
      }
      if (command.method === "remoteAuthWorkflow") {
        const lastWorkflowResult = options.enableOk
          ? {
              data: {
                deviceToken: "tf-dev-token",
                recoveryCodes: ["CODE-1", "CODE-2"],
              },
              kind: "remoteAuthWorkflow" as const,
              ok: true as const,
              operation: "twoFactorEnable",
              requestId: 1,
            }
          : {
              error: "invalid code",
              errorCode: "two_factor_invalid",
              kind: "remoteAuthWorkflow" as const,
              ok: false as const,
              operation: "twoFactorEnable",
              requestId: 1,
              status: 400,
            };
        return {
          kind: "syncStatus" as const,
          status: { effects: [], lastWorkflowResult },
        };
      }
      if (command.method === "syncNow") {
        if (options.syncNowError) {
          throw options.syncNowError;
        }
        return { kind: "syncStatus" as const, status: { effects: [] } };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return { client, dispatched };
}

describe("enableEngineTwoFactor", () => {
  test("wakes parked two-factor writes via syncNow(resetBackoff: true) after enabling", async () => {
    const tearleads = createShellWithRootKey();
    const { client, dispatched } = createFakeClient({ enableOk: true });

    const codes = await enableEngineTwoFactor(client, tearleads, {
      code: "123456",
      rememberDevice: true,
      setupChallenge: "challenge-1",
    });

    expect(codes).toEqual(["CODE-1", "CODE-2"]);
    expect(tearleads.session.snapshot.twoFactorDeviceToken).toBe(
      "tf-dev-token",
    );
    expect(dispatched.map((command) => command.method)).toEqual([
      "openIdentity",
      "remoteAuthWorkflow",
      "syncNow",
    ]);
    expect(dispatched[1]).toMatchObject({
      input: {
        operation: "twoFactorEnable",
        rootSigningKeyFingerprint: expect.any(String),
      },
      method: "remoteAuthWorkflow",
    });
    expect(
      dispatched[1]?.method === "remoteAuthWorkflow"
        ? dispatched[1].input
        : undefined,
    ).not.toHaveProperty("rootSigningSecretKeyBase64");
    expect(dispatched[2]).toEqual({ method: "syncNow", resetBackoff: true });
  });

  test("returns recovery codes even when sync has not started yet", async () => {
    const tearleads = createShellWithRootKey();
    const { client, dispatched } = createFakeClient({
      enableOk: true,
      syncNowError: new Error("sync_not_initialized"),
    });

    const codes = await enableEngineTwoFactor(client, tearleads, {
      code: "123456",
      rememberDevice: false,
      setupChallenge: "challenge-2",
    });

    expect(codes).toEqual(["CODE-1", "CODE-2"]);
    expect(dispatched).toContainEqual({
      method: "syncNow",
      resetBackoff: true,
    });
  });

  test("does not dispatch syncNow when twoFactorEnable is refused", async () => {
    const tearleads = createShellWithRootKey();
    const { client, dispatched } = createFakeClient({ enableOk: false });

    await expect(
      enableEngineTwoFactor(client, tearleads, {
        code: "000000",
        rememberDevice: false,
        setupChallenge: "challenge-3",
      }),
    ).rejects.toThrow("invalid code");
    expect(dispatched.map((command) => command.method)).toEqual([
      "openIdentity",
      "remoteAuthWorkflow",
    ]);
  });

  test("rejects setup and enable on device-backed identities without opening root keys", async () => {
    const tearleads = createEngineRuntimeShell({
      apiBaseUrl: "https://api.example.test",
      identity: {},
      logger: quietLogger,
    });
    disposers.push(() => tearleads.dispose());
    const { client, dispatched } = createFakeClient({ enableOk: true });

    await expect(beginEngineTwoFactorSetup(client, tearleads)).rejects.toThrow(
      /root signing key/i,
    );
    await expect(
      enableEngineTwoFactor(client, tearleads, {
        code: "123456",
        rememberDevice: false,
        setupChallenge: "challenge-4",
      }),
    ).rejects.toThrow(/root signing key/i);
    expect(dispatched).toEqual([]);
  });

  function createDeferredEnableClient(
    deviceToken: string,
    recoveryCodes: readonly string[],
  ) {
    const inFlight = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const client = {
      async dispatch(command: EngineClientCommand) {
        if (command.method === "openIdentity") {
          return answerTestOpenIdentity(command);
        }
        if (command.method === "remoteAuthWorkflow") {
          started.resolve();
          await inFlight.promise;
          return {
            kind: "syncStatus" as const,
            status: {
              effects: [],
              lastWorkflowResult: {
                data: { deviceToken, recoveryCodes },
                kind: "remoteAuthWorkflow" as const,
                ok: true as const,
                operation: "twoFactorEnable",
                requestId: 1,
              },
            },
          };
        }
        return { kind: "syncStatus" as const, status: { effects: [] } };
      },
      onSyncStatus: () => () => {},
    } as unknown as EngineClient;
    return { client, inFlight, started };
  }

  test.each([
    {
      label: "the user logs out mid-flight",
      mutate: async (tearleads: ReturnType<typeof createShellWithRootKey>) => {
        tearleads.session.logout();
      },
      token: "stale-tf-token",
    },
    {
      label: "the identity changes mid-flight",
      mutate: async (tearleads: ReturnType<typeof createShellWithRootKey>) => {
        await tearleads.identity.setKeyPairs({
          encapsulationKeyPair: generateKemSeedAndKeyPair(),
          signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(9)),
        });
      },
      token: "wrong-identity-tf-token",
    },
  ])(
    "does not persist twoFactorDeviceToken if $label",
    async ({ mutate, token }) => {
      const tearleads = createShellWithRootKey();
      tearleads.session.setContext({
        authToken: "tok-1",
        isAuthenticated: true,
        userId: "user-1",
      });
      const { client, inFlight, started } = createDeferredEnableClient(token, [
        "CODE-1",
      ]);

      const enabling = enableEngineTwoFactor(client, tearleads, {
        code: "123456",
        rememberDevice: true,
        setupChallenge: `challenge-${token}`,
      });
      await started.promise;
      await mutate(tearleads);
      inFlight.resolve();

      expect(await enabling).toEqual(["CODE-1"]);
      expect(tearleads.session.snapshot.twoFactorDeviceToken).toBeNull();
    },
  );
});

/** Answers each status read when the test does; `required` names an organization. */
function createStatusClient() {
  const reads: Array<{
    readonly answer: (required: string) => void;
    readonly refuse: () => void;
  }> = [];
  const result = (operation: string, requestId: number, fields: object) => ({
    kind: "syncStatus" as const,
    status: {
      effects: [],
      lastWorkflowResult: {
        kind: "remoteAuthWorkflow" as const,
        operation,
        requestId,
        ...fields,
      },
    },
  });
  const client = {
    dispatch(command: EngineClientCommand) {
      if (command.method !== "remoteAuthWorkflow") {
        throw new Error(`unexpected command: ${command.method}`);
      }
      const { operation } = command.input;
      if (operation !== "twoFactorStatus") {
        return Promise.resolve(
          result(operation, 99, { data: { enabled: false }, ok: true }),
        );
      }
      const requestId = reads.length + 1;
      return new Promise((resolve, reject) => {
        reads.push({
          answer: (required) =>
            resolve(
              result(operation, requestId, {
                data: { requiredByOrganizationIds: [required] },
                ok: true,
              }),
            ),
          refuse: () => reject(new Error("[sync_unauthenticated] refused")),
        });
      });
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  const read = (index: number) => {
    const found = reads[index];
    if (!found) throw new Error(`no status read ${index}`);
    return found;
  };
  return { client, read, reads };
}

async function flush() {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

describe("getCachedEngineTwoFactorStatus", () => {
  test("does not keep a refusal", async () => {
    const { client, read, reads } = createStatusClient();
    const refused = getCachedEngineTwoFactorStatus(client, "token-1");
    await flush();
    read(0).refuse();
    await expect(refused).rejects.toThrow("sync_unauthenticated");
    expect(readCachedEngineTwoFactorStatus(client, "token-1")).toBeNull();

    const next = getCachedEngineTwoFactorStatus(client, "token-1");
    await flush();
    read(1).answer("org-1");
    expect((await next).requiredByOrganizationIds).toEqual(["org-1"]);
    await getCachedEngineTwoFactorStatus(client, "token-1");
    expect(reads).toHaveLength(2);
  });

  test("does not keep an answer that a change has overtaken", async () => {
    const tearleads = createShellWithRootKey();
    const { client, read } = createStatusClient();
    const early = getCachedEngineTwoFactorStatus(client, "token-1");
    await flush();
    await disableEngineTwoFactor(client, tearleads, {
      code: "123456",
      method: "totp",
    });
    read(0).answer("org-old");
    await early;
    expect(
      readCachedEngineTwoFactorStatus(client, "token-1")
        ?.requiredByOrganizationIds,
    ).toEqual([]);
  });

  test("keeps sessions and identities apart", async () => {
    const alice = createStatusClient();
    const bob = createStatusClient();
    const first = getCachedEngineTwoFactorStatus(alice.client, "token-1");
    const second = getCachedEngineTwoFactorStatus(alice.client, "token-2");
    const other = getCachedEngineTwoFactorStatus(bob.client, "token-2");
    await flush();
    alice.read(1).answer("org-second");
    alice.read(0).answer("org-first");
    bob.read(0).answer("org-bob");
    await Promise.all([first, second, other]);

    const cached = (client: EngineClient, token: string) =>
      readCachedEngineTwoFactorStatus(client, token)?.requiredByOrganizationIds;
    expect(cached(alice.client, "token-1")).toBeUndefined();
    expect(cached(alice.client, "token-2")).toEqual(["org-second"]);
    expect(cached(bob.client, "token-2")).toEqual(["org-bob"]);
  });
});

describe("disableEngineTwoFactor", () => {
  function createDeferredDisableClient() {
    const inFlight = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const client = {
      async dispatch(command: EngineClientCommand) {
        if (command.method !== "remoteAuthWorkflow") {
          throw new Error(`unexpected command: ${command.method}`);
        }
        started.resolve();
        await inFlight.promise;
        return {
          kind: "syncStatus" as const,
          status: {
            effects: [],
            lastWorkflowResult: {
              data: {
                enabled: false,
                recoveryCodesRemaining: 0,
                requiredByOrganizationIds: [],
                sessionVerified: false,
              },
              kind: "remoteAuthWorkflow" as const,
              ok: true as const,
              operation: "twoFactorDisable",
              requestId: 1,
            },
          },
        };
      },
      onSyncStatus: () => () => {},
    } as unknown as EngineClient;
    return { client, inFlight, started };
  }

  async function runDeferredDisable(
    mutate?: (
      tearleads: ReturnType<typeof createShellWithRootKey>,
    ) => Promise<void>,
  ) {
    const tearleads = createShellWithRootKey();
    tearleads.session.setContext({
      authToken: "tok-1",
      isAuthenticated: true,
      twoFactorDeviceToken: "remembered-device",
      userId: "user-1",
    });
    const { client, inFlight, started } = createDeferredDisableClient();
    const disabling = disableEngineTwoFactor(client, tearleads, {
      code: "123456",
      method: "totp",
    });
    await started.promise;
    if (mutate) await mutate(tearleads);
    inFlight.resolve();
    return { status: await disabling, tearleads };
  }

  test.each([
    {
      expectedToken: null,
      label: "clears twoFactorDeviceToken when the same sign-in remains active",
      mutate: undefined,
    },
    {
      expectedToken: "next-sign-in-token",
      label:
        "does not clear twoFactorDeviceToken if the user signs in again mid-flight",
      mutate: async (tearleads: ReturnType<typeof createShellWithRootKey>) => {
        tearleads.session.logout();
        tearleads.session.setContext({
          authToken: "tok-2",
          isAuthenticated: true,
          twoFactorDeviceToken: "next-sign-in-token",
          userId: "user-1",
        });
      },
    },
    {
      expectedToken: "other-identity-token",
      label:
        "does not clear twoFactorDeviceToken if the identity changes mid-flight",
      mutate: async (tearleads: ReturnType<typeof createShellWithRootKey>) => {
        await tearleads.identity.setKeyPairs({
          encapsulationKeyPair: generateKemSeedAndKeyPair(),
          signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(9)),
        });
        tearleads.session.setContext({
          twoFactorDeviceToken: "other-identity-token",
        });
      },
    },
  ])("$label", async ({ expectedToken, mutate }) => {
    const { status, tearleads } = await runDeferredDisable(mutate);
    expect(status.enabled).toBe(false);
    expect(tearleads.session.snapshot.twoFactorDeviceToken).toBe(expectedToken);
  });
});
