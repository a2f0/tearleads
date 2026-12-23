import { afterEach, describe, expect, test } from "bun:test";
import {
  createRootShell,
  ENROLLMENT_API_BASE_URL,
  ENROLLMENT_USER_ID,
} from "../../../test/helpers/client/enrollmentTestEngine";
import type { EngineClient, EngineClientCommand } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  DEVICE_STILL_REGISTERED_REASON,
  startEngineDevicePairing,
} from "./engineDevicePairingStart";
import { finishEngineDevicePairing } from "./enginePairingAndDevices";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Refusal {
  readonly error: string;
  readonly errorCode?: string;
  readonly status?: number;
}

const STILL_REGISTERED: Refusal = {
  error: "this device is still registered with its account",
  errorCode: "device_still_registered",
};

/** An engine that a sign-out has stopped. It pairs, or refuses as told. */
function stoppedEngine(
  refusal: Refusal | null = null,
  readsAccount: () => string | null = () => ENROLLMENT_USER_ID,
) {
  const commands: EngineClientCommand[] = [];
  let lifecycle: "active" | "logged_out" = "logged_out";
  const status = () => ({ authenticated: false, effects: [], lifecycle });
  const client = {
    onSyncStatus: () => () => undefined,
    async dispatch(command: EngineClientCommand) {
      commands.push(command);
      if (command.method === "getBoundUserId") {
        return { kind: "boundUserId", userId: readsAccount() };
      }
      if (command.method === "syncStart") lifecycle = "active";
      if (command.method !== "remoteAuthWorkflow") {
        return { kind: "syncStatus", status: status() };
      }
      if (lifecycle !== "active") throw new Error("sync engine is logged out");
      const { operation } = command.input;
      const lastWorkflowResult = {
        kind: "remoteAuthWorkflow",
        operation,
        requestId: 1,
        ...(refusal
          ? { ...refusal, ok: false }
          : {
              data: {
                expiresAt: "2099-01-01T00:00:00Z",
                pairingId: "pairing-1",
                pairingToken: "token-1",
                sasCode: "123-456",
              },
              ok: true,
            }),
      };
      return {
        kind: "syncStatus",
        status: { ...status(), lastWorkflowResult },
      };
    },
  } as unknown as EngineClient;
  const askedFor = () =>
    commands.flatMap((command) =>
      command.method === "remoteAuthWorkflow" ? [command.input] : [],
    );
  return { askedFor, client };
}

async function shell(): Promise<Tearleads> {
  const tearleads = await createRootShell();
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}

const account = (tearleads: Tearleads, any = false) => ({
  any,
  apiBaseUrl: ENROLLMENT_API_BASE_URL,
  tearleads,
});

describe("starting a pairing after a sign-out", () => {
  test("names the account of this install, so that its device is looked up", async () => {
    const { askedFor, client } = stoppedEngine();
    const outcome = await startEngineDevicePairing(
      client,
      undefined,
      account(await shell()),
    );
    expect(outcome.status).toBe("started");
    expect(askedFor()).toMatchObject([
      { operation: "startDevicePairing", userId: ENROLLMENT_USER_ID },
    ]);
  });

  test("names none for a pairing with any account, or if there is none", async () => {
    for (const [any, userId] of [
      [true, ENROLLMENT_USER_ID],
      [false, null],
    ] as const) {
      const { askedFor, client } = stoppedEngine(null, () => userId);
      const outcome = await startEngineDevicePairing(
        client,
        undefined,
        account(await shell(), any),
      );
      expect(outcome.status).toBe("started");
      expect(askedFor()).toHaveLength(1);
      expect(askedFor()[0]).not.toHaveProperty("userId");
    }
  });

  test("tells a device that is still registered from a failure", async () => {
    const refused = stoppedEngine(STILL_REGISTERED);
    expect(
      await startEngineDevicePairing(
        refused.client,
        undefined,
        account(await shell()),
      ),
    ).toEqual({ status: "still-registered" });
    const failed = stoppedEngine({ error: "Service Unavailable", status: 503 });
    expect(
      await startEngineDevicePairing(
        failed.client,
        undefined,
        account(await shell()),
      ),
    ).toMatchObject({ status: "unavailable" });
  });

  test("starts nothing if the account cannot be read", async () => {
    const { askedFor, client } = stoppedEngine(null, () => {
      throw new Error("database is locked");
    });
    expect(
      await startEngineDevicePairing(client, undefined, account(await shell())),
    ).toEqual({
      reason: "The account of this device could not be read.",
      status: "unavailable",
    });
    expect(askedFor()).toEqual([]);
  });
});

test("a pairing that ends at a device in use says so", async () => {
  const { client } = stoppedEngine(STILL_REGISTERED);
  const tearleads = await shell();
  expect(
    await finishEngineDevicePairing(
      client,
      tearleads,
      "pairing-1",
      tearleads.identity.signingFingerprint ?? "",
      undefined,
      null,
      ENROLLMENT_API_BASE_URL,
    ),
  ).toEqual({ reason: DEVICE_STILL_REGISTERED_REASON, status: "unavailable" });
});
