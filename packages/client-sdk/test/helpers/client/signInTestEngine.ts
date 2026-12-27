import { createHash } from "node:crypto";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { createEngineRuntimeShell } from "../../../src/client/runtime/engineRuntimeShell";
import { createMemoryBlobStore } from "../../../src/data/blobs/memoryBlobStore";
import type { EngineClient, EngineClientCommand } from "../../../src/engine";
import { renewSessionViaEngine } from "../../../src/engine-workflows/auth/engineRenewalSignIn";
import type { Tearleads } from "../../../src/Tearleads";
import type { TearleadsOptions } from "../../../src/TearleadsOptions";
import { quietLogger } from "../data/clientTestSupport";

export const SIGN_IN_API_BASE_URL = "https://api.example.test";
export const SIGN_IN_USER_ID = "user-1";

/**
 * The shell of an install that holds the root key. With `engine`, a session that
 * the server refuses is renewed through it.
 */
export async function createRootShell(
  options: {
    readonly detectDeviceDescriptor?: TearleadsOptions["detectDeviceDescriptor"];
    readonly engine?: EngineClient | undefined;
    readonly logger?: typeof quietLogger | undefined;
  } = {},
): Promise<Tearleads> {
  const { detectDeviceDescriptor, engine, logger = quietLogger } = options;
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const tearleads: Tearleads = createEngineRuntimeShell({
    apiBaseUrl: SIGN_IN_API_BASE_URL,
    blobStoreFactory: () => createMemoryBlobStore(),
    detectDeviceDescriptor,
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
      signingKeyPair,
    },
    logger,
    ...(engine
      ? {
          onSessionExpired: () =>
            renewSessionViaEngine(engine, tearleads, SIGN_IN_API_BASE_URL),
        }
      : {}),
    online: true,
  });
  return tearleads;
}

interface WorkflowError {
  readonly error: string;
  readonly errorCode?: string | undefined;
  readonly status?: number | undefined;
}

type SignInCommand = Extract<
  EngineClientCommand,
  { readonly method: "remoteAuthWorkflow" }
>["input"] & { readonly operation: "login" };

/** What a sign-in answers besides its session, or why it is refused. */
export type SignInAnswer = WorkflowError | Readonly<Record<string, unknown>>;

/**
 * An engine that signs in and out as told. Its sign-ins open the sessions `tok-1`, `tok-2`
 * and so on. Which key it uses, and how it adds a device, is tested in
 * `tests_sign_in_key.rs` and `tests_sign_in_enrollment.rs`.
 */
export function createSignInTestEngine(
  options: {
    /** Runs before it answers a command of another kind. */
    readonly onCommand?: (
      method: EngineClientCommand["method"],
    ) => Promise<void> | void;
    /** Answers the sign-in, counted from one. */
    readonly onSignIn?: (
      count: number,
    ) => Promise<SignInAnswer | null> | SignInAnswer | null;
    /** Leaves the sign-in in flight without answering so callers can test timeouts. */
    readonly stallSignIn?: boolean | undefined;
  } = {},
) {
  const commands: EngineClientCommand[] = [];
  const signIns: SignInCommand[] = [];
  let lifecycle: "active" | "logged_out" = "logged_out";
  let nextId = 1;
  const status = () => ({
    authenticated: lifecycle === "active",
    effects: [],
    lifecycle,
  });
  const finish = (
    operation:
      | "finishDevicePairing"
      | "login"
      | "logout"
      | "recoverWithSeedPhrase",
    result:
      | (WorkflowError & { readonly ok: false })
      | { readonly data: Readonly<Record<string, unknown>>; readonly ok: true },
  ) => ({
    kind: "syncStatus" as const,
    status: {
      ...status(),
      lastWorkflowResult: {
        ...result,
        kind: "remoteAuthWorkflow" as const,
        operation,
        requestId: nextId++,
      },
    },
  });
  const signIn = async (input: SignInCommand) => {
    const count = signIns.push(input);
    if (options.stallSignIn) {
      const requestId = nextId++;
      return {
        kind: "syncStatus" as const,
        status: {
          ...status(),
          effects: [
            {
              request: {
                bodyBase64: "",
                headers: [],
                method: "POST",
                url: `${SIGN_IN_API_BASE_URL}/auth/challenge`,
              },
              requestId,
              type: "sendHttp" as const,
            },
          ],
          pendingHttpRequestId: requestId,
        },
      };
    }
    const answer = (await options.onSignIn?.(count)) ?? {};
    return "error" in answer
      ? finish("login", { ...(answer as WorkflowError), ok: false })
      : finish("login", {
          data: { token: `tok-${count}`, userId: SIGN_IN_USER_ID, ...answer },
          ok: true,
        });
  };
  const client = {
    async dispatch(command: EngineClientCommand) {
      commands.push(command);
      if (command.method === "remoteAuthWorkflow") {
        const { input } = command;
        if (input.operation === "login") return signIn(input);
        if (input.operation === "logout") {
          return finish("logout", { data: { loggedOut: true }, ok: true });
        }
        if (input.operation === "recoverWithSeedPhrase") {
          if (lifecycle !== "active")
            throw new Error("the engine is logged out");
          return finish("recoverWithSeedPhrase", {
            data: {
              deviceId: "device-recovered",
              rootSigningKeyFingerprint: input.expectedRootFingerprint,
              status: "recovered",
              token: "tok-recovered",
              userId: SIGN_IN_USER_ID,
            },
            ok: true,
          });
        }
        if (input.operation === "finishDevicePairing") {
          lifecycle = "active";
          return finish("finishDevicePairing", {
            data: {
              deviceId: "device-paired",
              token: "tok-paired",
              userId: SIGN_IN_USER_ID,
            },
            ok: true,
          });
        }
        throw new Error(`unexpected operation: ${input.operation}`);
      }
      await options.onCommand?.(command.method);
      switch (command.method) {
        case "openIdentity":
          return {
            kind: "identityOpened" as const,
            result: {
              encapsulationFingerprint: createHash("sha256")
                .update(command.keyPairs.encapsulationPublicKey)
                .digest("hex"),
              signingFingerprint: createHash("sha256")
                .update(command.keyPairs.signingPublicKey)
                .digest("hex"),
            },
          };
        case "closeIdentity":
          return { kind: "identityClosed" as const };
        case "getBoundUserId":
          return { kind: "boundUserId" as const, userId: null };
        case "syncLogout":
          lifecycle = "logged_out";
          return { kind: "syncStatus" as const, status: status() };
        case "syncStart":
          lifecycle = "active";
          return { kind: "syncStatus" as const, status: status() };
        case "syncStatus":
          return { kind: "syncStatus" as const, status: status() };
        default:
          throw new Error(`unexpected command: ${command.method}`);
      }
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return {
    client,
    commands,
    /** What the page asked of each sign-in. */
    signIns,
  };
}
