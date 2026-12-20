import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
} from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
} from "../../engine";
import { bindEngineKeyRotation } from "./engineKeyRotation";
import type { KeyRotationTiming } from "./engineKeyRotationMachine";

export const API_BASE_URL = "https://api.example.test";
export const PERSONAL = "org-own";
export const ALICE = "alice";

export const CONNECTED = {
  authenticated: true,
  lifecycle: "active",
  organizationMemberships: [],
  organizationMembershipsRevision: "r1",
  pendingAttachmentSyncs: [],
  pendingDocumentSyncs: [],
  pendingHttpRequestId: null,
  realtimeState: "acknowledged",
} as unknown as EngineWasmSyncStatus;

interface SentInput {
  readonly operation: string;
  readonly organizationId?: unknown;
}

/** An engine that answers from `local` and records what it is asked to send. */
export function createEngine() {
  const statusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const sent: SentInput[] = [];
  const feedListeners = new Set<() => void>();
  /** What the next looks at shared organizations end with. */
  const looks: Array<Readonly<Record<string, unknown>>> = [];
  const local = { keyEpochCount: 1, read: Promise.resolve() };
  let reads = 0;
  let refusals = 0;
  let status = CONNECTED;
  let nextId = 1;
  const answerTo = (input: object) =>
    "includeAllMembers" in input
      ? (looks.shift() ?? { status: "idle" })
      : { status: "rotated" };
  const answer = (command: EngineClientCommand) => {
    switch (command.method) {
      case "getDeviceEnrollment":
        return {
          enrollment: {
            keyEpochCount: local.keyEpochCount,
            status: "enrolled",
          },
          kind: "deviceEnrollment",
        };
      case "syncStatus":
        return { kind: "syncStatus", status };
      case "remoteAuthWorkflow":
      case "remoteOrgWorkflow": {
        const { input } = command;
        sent.push({ ...input });
        const refused =
          input.operation === "flushPersonalOrgRotation" && refusals > 0;
        if (refused) refusals -= 1;
        const requestId = nextId++;
        const result = {
          kind: command.method,
          operation: input.operation,
          requestId,
          ...(refused
            ? { error: "conflict", ok: false, status: 409 }
            : { data: answerTo(input), ok: true }),
        };
        return {
          kind: "syncStatus",
          status: { ...status, effects: [], lastWorkflowResult: result },
        };
      }
      default:
        throw new Error(`unexpected command: ${command.method}`);
    }
  };
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "getDeviceEnrollment") {
        reads += 1;
        await local.read;
      }
      // The worker's answer never comes in the same turn.
      if (command.method === "remoteOrgWorkflow") await Bun.sleep(0);
      return answer(command);
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribe(_slice: string, listener: () => void) {
      feedListeners.add(listener);
      return () => feedListeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    /** An organization has changed. */
    changeFeed() {
      for (const listener of feedListeners) listener();
    },
    client,
    emit(next: EngineWasmSyncStatus) {
      status = next;
      for (const listener of statusListeners) listener(next);
    },
    listeners: () => statusListeners.size + feedListeners.size,
    local,
    looks,
    /** How often a check has asked for this install's own keys. */
    reads: () => reads,
    refuseNext(count: number) {
      refusals = count;
    },
    /** The organizations that a rotation was asked for, in order. */
    rotations: () =>
      sent
        .filter((input) => input.operation === "flushPersonalOrgRotation")
        .map((input) => input.organizationId),
    sent,
  };
}

export const cleanups: Array<() => void> = [];
export function cleanUp() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

export function signedIn() {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
  });
  tearleads.session.setContext({
    authToken: "token",
    defaultOrganizationId: PERSONAL,
    isAuthenticated: true,
    organizationId: PERSONAL,
    userId: ALICE,
  });
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}

export function follow(intervalMs = 5) {
  const engine = createEngine();
  const tearleads = signedIn();
  const timing: KeyRotationTiming = {
    afterConnectMs: 0,
    maxQuietWaitMs: intervalMs,
    maxRetryMs: intervalMs,
    minIntervalMs: intervalMs,
    repeatMs: null,
  };
  const unbind = bindEngineKeyRotation(engine.client, tearleads, {
    apiBaseUrl: API_BASE_URL,
    sharedTiming: timing,
    timing,
  });
  cleanups.push(unbind);
  return { engine, tearleads, unbind };
}

/** Lets every check that can start by now run to its end. */
export const settle = () => Bun.sleep(40);

export async function until(done: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(1);
  }
}
