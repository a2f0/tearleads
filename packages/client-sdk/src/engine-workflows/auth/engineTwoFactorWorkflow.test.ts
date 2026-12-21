import { afterEach, describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { enableEngineTwoFactor } from "./engineTwoFactorWorkflow";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function createShellWithRootKey() {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
    identity: {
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
    const tearleads = await createShellWithRootKey();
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
      "remoteAuthWorkflow",
      "syncNow",
    ]);
    expect(dispatched[1]).toEqual({ method: "syncNow", resetBackoff: true });
  });

  test("returns recovery codes even when sync has not started yet", async () => {
    const tearleads = await createShellWithRootKey();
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
    const tearleads = await createShellWithRootKey();
    const { client, dispatched } = createFakeClient({ enableOk: false });

    await expect(
      enableEngineTwoFactor(client, tearleads, {
        code: "000000",
        rememberDevice: false,
        setupChallenge: "challenge-3",
      }),
    ).rejects.toThrow("invalid code");
    expect(dispatched.map((command) => command.method)).toEqual([
      "remoteAuthWorkflow",
    ]);
  });
});
