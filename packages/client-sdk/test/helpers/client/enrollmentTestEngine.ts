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

export const ENROLLMENT_API_BASE_URL = "https://api.example.test";
export const ENROLLMENT_USER_ID = "user-1";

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
    apiBaseUrl: ENROLLMENT_API_BASE_URL,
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
            renewSessionViaEngine(engine, tearleads, ENROLLMENT_API_BASE_URL),
        }
      : {}),
    online: true,
  });
  return tearleads;
}

interface WorkflowError {
  readonly error: string;
  readonly errorCode?: string | undefined;
  readonly kind: "error";
  readonly status?: number | undefined;
}

export type EnrollAnswer =
  { readonly kind: "enrolled" } | { readonly kind: "removed" } | WorkflowError;

/**
 * An engine that signs in, enrolls and signs out as told. Its sign-ins open the
 * sessions `tok-1`, `tok-2` and so on.
 */
export function createEnrollmentTestEngine(
  answers: EnrollAnswer[],
  options?: {
    /** Its database names the account though it holds no record of a device. */
    readonly knowsAccount?: boolean;
    readonly onEnroll?: () => Promise<void>;
    /** Runs before it answers a command that only reads, or that starts sync. */
    readonly onCommand?: (
      method: EngineClientCommand["method"],
    ) => Promise<void> | void;
    /** Answers a sign-out; without it, each one works. */
    readonly onLogout?: () => Promise<WorkflowError | null>;
    /** Refuses the sign-in, counted from one, or adds to its answer. */
    readonly onSignIn?: (
      count: number,
    ) => WorkflowError | Readonly<Record<string, unknown>> | null;
    readonly storedStatus?: "enrolled" | "pending" | "removed";
  },
) {
  let enrollmentStatus: "enrolled" | "pending" | "removed" | null =
    options?.storedStatus ?? null;
  const signInKeys: Array<"device" | "root"> = [];
  const signInTrusts: Array<string | undefined> = [];
  const enrolledDescriptors: unknown[] = [];
  let renewing = false;
  let logoutCalls = 0;
  let enrollCalls = 0;
  let inFlightEnrolls = 0;
  let maxConcurrentEnrolls = 0;
  let nextId = 1;
  const activeStatus = {
    authenticated: true,
    effects: [],
    lifecycle: "active" as const,
  };
  const succeed = (
    operation: "enrollDevice" | "login" | "logout",
    data: Readonly<Record<string, unknown>>,
  ) => ({
    kind: "syncStatus" as const,
    status: {
      ...activeStatus,
      lastWorkflowResult: {
        data,
        kind: "remoteAuthWorkflow" as const,
        ok: true as const,
        operation,
        requestId: nextId++,
      },
    },
  });
  const fail = (
    operation: "enrollDevice" | "login" | "logout",
    answer: WorkflowError,
  ) => ({
    kind: "syncStatus" as const,
    status: {
      ...activeStatus,
      lastWorkflowResult: {
        error: answer.error,
        ...(answer.errorCode ? { errorCode: answer.errorCode } : {}),
        kind: "remoteAuthWorkflow" as const,
        ok: false as const,
        operation,
        requestId: nextId++,
        ...(answer.status !== undefined ? { status: answer.status } : {}),
      },
    },
  });
  /** As the engine does. `tests_sign_in_key.rs` has the whole rule. */
  const pickSignInKey = (input: {
    readonly addDevice?: boolean;
    readonly challengeHex?: string;
    readonly userId?: string;
  }): "device" | "root" | WorkflowError => {
    if (input.challengeHex || enrollmentStatus === "pending") return "root";
    if (enrollmentStatus === "enrolled") return "device";
    const isKnown = options?.knowsAccount || input.userId !== undefined;
    const errorCode =
      enrollmentStatus === "removed"
        ? "device_removed"
        : isKnown && !input.addDevice
          ? "device_unknown"
          : null;
    return errorCode
      ? { error: "refused", errorCode, kind: "error" as const }
      : "root";
  };
  const client = {
    async dispatch(command: EngineClientCommand) {
      if (command.method !== "remoteAuthWorkflow") {
        await options?.onCommand?.(command.method);
      }
      if (command.method === "getBoundUserId") {
        const known = options?.knowsAccount || enrollmentStatus !== null;
        return {
          kind: "boundUserId" as const,
          userId: known ? ENROLLMENT_USER_ID : null,
        };
      }
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment: enrollmentStatus
            ? {
                chainStateHash: "head-1",
                chainVersion: 1,
                deviceId: "dev-1",
                status: enrollmentStatus,
              }
            : null,
          kind: "deviceEnrollment" as const,
        };
      }
      if (command.method === "syncStatus" || command.method === "syncStart") {
        return {
          kind: "syncStatus" as const,
          status: {
            ...activeStatus,
            ...(renewing ? { sessionStanding: "renewing" as const } : {}),
          },
        };
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "login"
      ) {
        const picked = pickSignInKey(command.input);
        if (typeof picked !== "string") return fail("login", picked);
        signInKeys.push(picked);
        signInTrusts.push(command.input.twoFactorDeviceToken);
        const count = signInKeys.length;
        const answer = options?.onSignIn?.(count) ?? {};
        return isWorkflowError(answer)
          ? fail("login", answer)
          : succeed("login", {
              token: `tok-${count}`,
              usedEnrolledDeviceKey: picked === "device",
              userId: ENROLLMENT_USER_ID,
              ...answer,
            });
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "logout"
      ) {
        logoutCalls += 1;
        const answer = await options?.onLogout?.();
        return answer
          ? fail("logout", answer)
          : succeed("logout", { loggedOut: true });
      }
      if (
        command.method === "remoteAuthWorkflow" &&
        command.input.operation === "enrollDevice"
      ) {
        enrollCalls += 1;
        enrolledDescriptors.push(command.input.descriptor);
        inFlightEnrolls += 1;
        maxConcurrentEnrolls = Math.max(maxConcurrentEnrolls, inFlightEnrolls);
        try {
          await options?.onEnroll?.();
          const answer = answers.shift() ?? { kind: "enrolled" };
          if (answer.kind === "enrolled") {
            enrollmentStatus = "enrolled";
            return succeed("enrollDevice", {
              chainStateHash: "head-1",
              chainVersion: 1,
              deviceId: "dev-1",
              keyEpochCount: 1,
              outcome: "enrolled",
            });
          }
          if (answer.kind === "removed") {
            enrollmentStatus = "removed";
            return succeed("enrollDevice", {
              deviceId: "dev-1",
              outcome: "removed",
            });
          }
          return fail("enrollDevice", answer);
        } finally {
          inFlightEnrolls -= 1;
        }
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  return {
    client,
    /** What each enrollment said about the device. */
    enrolledDescriptors,
    get enrollCalls() {
      return enrollCalls;
    },
    get enrollmentStatus() {
      return enrollmentStatus;
    },
    get maxConcurrentEnrolls() {
      return maxConcurrentEnrolls;
    },
    get logoutCalls() {
      return logoutCalls;
    },
    /** What live sync stores as soon as it reads that the device was removed. */
    keepRemoval() {
      enrollmentStatus = "removed";
    },
    /** From now on it renews its session by itself, without an end. */
    startRenewing() {
      renewing = true;
    },
    signInKeys,
    /** The two-factor trust that each sign-in offered. */
    signInTrusts,
  };
}

function isWorkflowError(
  answer: WorkflowError | Readonly<Record<string, unknown>>,
): answer is WorkflowError {
  return answer.kind === "error";
}
