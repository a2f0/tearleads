import { createHash } from "node:crypto";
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

const API_BASE_URL = "https://api.example.test";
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

type Answer = Readonly<Record<string, unknown>>;

/** How a workflow ends, or null while the engine says nothing. */
function endOfWorkflow(
  input: SentInput,
  isRefused: boolean,
  looks: Array<Answer | null>,
) {
  if (isRefused) return { error: "conflict", ok: false, status: 409 };
  if (input.operation === "removeDevice") {
    return {
      data: { personalOrgRotated: true },
      ok: true,
    };
  }
  const data = looks.length > 0 ? looks.shift() : { status: "idle" };
  return data ? { data, ok: true } : null;
}

function subscribeTo<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function answerTestOpenIdentity(
  command: Extract<EngineClientCommand, { readonly method: "openIdentity" }>,
) {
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
}

function answerEngineCommand(
  command: EngineClientCommand,
  state: {
    readonly looks: Array<Answer | null>;
    nextId: number;
    refusals: number;
    readonly sent: SentInput[];
    readonly status: EngineWasmSyncStatus;
  },
) {
  if (command.method === "openIdentity") {
    return answerTestOpenIdentity(command);
  }
  if (command.method === "syncStatus") {
    return { kind: "syncStatus", status: state.status };
  }
  if (
    command.method !== "remoteAuthWorkflow" &&
    command.method !== "remoteOrgWorkflow"
  ) {
    throw new Error(`unexpected command: ${command.method}`);
  }
  const { input } = command;
  state.sent.push({ ...input });
  const refused =
    input.operation === "flushPersonalOrgRotation" && state.refusals > 0;
  if (refused) state.refusals -= 1;
  const end = endOfWorkflow(input, refused, state.looks);
  const lastWorkflowResult = end && {
    kind: command.method,
    operation: input.operation,
    requestId: state.nextId++,
    ...end,
  };
  return {
    kind: "syncStatus",
    status: { ...state.status, effects: [], lastWorkflowResult },
  };
}

/** An engine that answers from `local` and records what it is asked to send. */
export function createEngine(initialStatus: EngineWasmSyncStatus = CONNECTED) {
  const statusListeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const feedListeners = new Set<() => void>();
  const state = {
    local: {
      /** Holds the answers of org workflows back. */
      orgAnswer: Promise.resolve(),
    },
    /** What the next looks at shared organizations end with, null for nothing. */
    looks: [] as Array<Answer | null>,
    nextId: 1,
    refusals: 0,
    sent: [] as SentInput[],
    status: initialStatus,
  };
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      const answered = answerEngineCommand(command, state);
      if (command.method === "remoteOrgWorkflow") {
        await state.local.orgAnswer;
        // The worker's answer never comes in the same turn.
        await Bun.sleep(0);
      }
      return answered;
    },
    onSyncStatus: (listener: (next: EngineWasmSyncStatus) => void) =>
      subscribeTo(statusListeners, listener),
    subscribe: (_slice: string, listener: () => void) =>
      subscribeTo(feedListeners, listener),
  } as unknown as EngineClient;
  return {
    /** An organization has changed. */
    changeFeed() {
      for (const listener of feedListeners) listener();
    },
    client,
    emit(next: EngineWasmSyncStatus) {
      state.status = next;
      for (const listener of statusListeners) listener(next);
    },
    local: state.local,
    looks: state.looks,
    refuseNext(count: number) {
      state.refusals = count;
    },
    /** The organizations that a rotation was asked for, in order. */
    rotations: () =>
      state.sent
        .filter((input) => input.operation === "flushPersonalOrgRotation")
        .map((input) => input.organizationId),
    sent: state.sent,
  };
}

export const cleanups: Array<() => void> = [];
export function cleanUp() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

export function signedIn() {
  const signingKeyPair = generateSigningKeyPair(new Uint8Array(32).fill(7));
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair,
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

export function testTiming(intervalMs = 5): KeyRotationTiming {
  return {
    afterConnectMs: 0,
    maxQuietWaitMs: intervalMs,
    maxRetryMs: intervalMs,
    minIntervalMs: intervalMs,
    repeatMs: null,
  };
}

export function follow(intervalMs = 5) {
  const engine = createEngine();
  const tearleads = signedIn();
  const unbind = bindEngineKeyRotation(engine.client, tearleads, {
    sharedTiming: testTiming(intervalMs),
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
