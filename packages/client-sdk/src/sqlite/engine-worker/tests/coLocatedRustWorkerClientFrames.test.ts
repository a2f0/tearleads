import { describe, expect, test } from "bun:test";
import {
  decodeRpcMethod,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import {
  type CoLocatedRustDedicatedWorker,
  CoLocatedRustWorkerClient,
} from "../coLocatedRustWorkerClient";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
  CoLocatedRustWorkerResultPayload,
} from "../coLocatedRustWorkerProtocol";
import { waitUntil } from "./coLocatedEngine.testUtils";

const OPENED: CoLocatedRustWorkerResultPayload = {
  kind: "opened",
  version: {
    registeredKinds: ["note"],
    schemaVersion: 31,
    tableCount: 90,
    version: "0.1.0",
  },
};

interface PostedFrame {
  /** The very array the client posted; a real worker would detach it. */
  readonly bytes: Uint8Array;
  readonly rpc: string;
  readonly transfer: ReadonlyArray<Transferable>;
  /** Whether the client had zeroed it before the worker answered. */
  zeroedWhileRunning: boolean;
}

/**
 * A worker that answers `open` and every frame, and unlike a real one leaves
 * posted buffers attached so the test can see what the client still holds.
 */
function createStubWorker(
  options: {
    readonly answerDelayMs?: (rpc: string) => number;
    readonly failPost?: (rpc: string) => boolean;
  } = {},
) {
  const listeners = new Set<(event: MessageEvent<unknown>) => void>();
  const frames: PostedFrame[] = [];
  const answers: Uint8Array[] = [];
  let reported = false;
  const emit = (data: CoLocatedRustWorkerMessage) => {
    for (const listener of Array.from(listeners)) {
      listener(new MessageEvent("message", { data }));
    }
  };
  const worker: CoLocatedRustDedicatedWorker = {
    addEventListener(
      type: "message" | "error",
      listener:
        | ((event: MessageEvent<unknown>) => void)
        | ((event: Event) => void),
    ) {
      if (type === "message") {
        listeners.add(listener as (event: MessageEvent<unknown>) => void);
        if (reported) return;
        reported = true;
        queueMicrotask(() => emit({ event: "workerStarted" }));
      }
    },
    postMessage(request: CoLocatedRustWorkerRequest, transfer) {
      if (request.method === "open") {
        queueMicrotask(() =>
          emit({ id: request.id, ok: true, payload: OPENED }),
        );
        return;
      }
      if (request.method !== "rawProto") {
        return;
      }
      const rpc = decodeRpcMethod(request.bytes);
      const posted: PostedFrame = {
        bytes: request.bytes,
        rpc,
        transfer: transfer ?? [],
        zeroedWhileRunning: false,
      };
      frames.push(posted);
      queueMicrotask(() => {
        posted.zeroedWhileRunning = isZeroed(posted.bytes);
      });
      if (options.failPost?.(rpc)) {
        throw new Error("DataCloneError");
      }
      const bytes = rpcOk([]);
      answers.push(bytes);
      setTimeout(
        () =>
          emit({
            id: request.id,
            ok: true,
            payload: { bytes, kind: "rawProto" },
          }),
        options.answerDelayMs?.(rpc) ?? 0,
      );
    },
    removeEventListener(
      type: "message" | "error",
      listener:
        | ((event: MessageEvent<unknown>) => void)
        | ((event: Event) => void),
    ) {
      if (type === "message") {
        listeners.delete(listener as (event: MessageEvent<unknown>) => void);
      }
    },
    terminate() {
      listeners.clear();
    },
  };
  return { answers, frames, worker };
}

async function startClient(
  stub: ReturnType<typeof createStubWorker>,
  commandTimeoutMs = 1_000,
): Promise<CoLocatedRustWorkerClient> {
  const failures: string[] = [];
  let ready = false;
  const client = new CoLocatedRustWorkerClient(
    {
      cipher: "chacha20",
      dbName: "worker-client-frames-test",
      key: "33".repeat(32),
      persistence: "memory",
      scopeKey: "scope-worker-client-frames",
    },
    () => stub.worker,
    commandTimeoutMs,
    (reason) => failures.push(reason),
    {},
  );
  client.start(() => {
    ready = true;
  });
  await waitUntil(() => ready || failures.length > 0);
  expect(failures).toEqual([]);
  return client;
}

function isZeroed(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes.every((byte) => byte === 0);
}

const LIST = "tearleads.engine.v1.EngineDocumentService/ListDocuments";
const VERIFY_SEED =
  "tearleads.engine.v1.EngineRemoteWorkflowService/SeedVerifyLocal";
const VERIFY_SEED_COMMAND = {
  method: "seedVerifyLocal",
  params: {
    assets: {},
    rootId: "root-1",
    signingPrivateKeyBase64: Buffer.alloc(32, 7).toString("base64"),
    writerUserId: "user-1",
  },
} as const;

describe("CoLocatedRustWorkerClient frames", () => {
  test("hands each frame's buffer to the worker and keeps no plaintext of it", async () => {
    const stub = createStubWorker();
    const client = await startClient(stub);
    try {
      await expect(
        client.runCommand({ containerId: "ctr-1", method: "listDocuments" }),
      ).resolves.toEqual({ documents: [], kind: "documents" });
      const frame = stub.frames.find(({ rpc }) => rpc === LIST);
      if (!frame) throw new Error("no ListDocuments frame was posted");
      expect(frame.transfer).toHaveLength(1);
      // The stub left the buffer attached, so the client still held it after
      // posting, and zeroed it without waiting for the answer.
      expect(frame.zeroedWhileRunning).toBe(true);
      expect(isZeroed(frame.bytes)).toBe(true);
      // The answers were decoded and zeroed too.
      expect(stub.answers.length).toBeGreaterThan(0);
      expect(stub.answers.every(isZeroed)).toBe(true);
    } finally {
      await client.stop(true);
    }
  });

  test("zeroes a frame it could not post", async () => {
    const stub = createStubWorker({ failPost: (rpc) => rpc === LIST });
    const client = await startClient(stub);
    try {
      await expect(
        client.runCommand({ containerId: "ctr-1", method: "listDocuments" }),
      ).rejects.toThrow("DataCloneError");
      const frame = stub.frames.find(({ rpc }) => rpc === LIST);
      if (!frame) throw new Error("no ListDocuments frame was posted");
      expect(frame.zeroedWhileRunning).toBe(true);
    } finally {
      await client.stop(true);
    }
  });

  test("waits longer for a command that seeds a whole dataset", async () => {
    const stub = createStubWorker({
      answerDelayMs: (rpc) => (rpc === VERIFY_SEED ? 40 : 0),
    });
    const client = await startClient(stub, 20);
    try {
      await expect(
        client.runCommand(VERIFY_SEED_COMMAND),
      ).resolves.toMatchObject({ kind: "localSeedVerified" });
    } finally {
      await client.stop(true);
    }
  });

  test("zeroes an answer that arrives after its call timed out", async () => {
    const stub = createStubWorker({
      answerDelayMs: (rpc) => (rpc === LIST ? 80 : 0),
    });
    const client = await startClient(stub, 20);
    try {
      await expect(
        client.runCommand({ containerId: "ctr-1", method: "listDocuments" }),
      ).rejects.toThrow(
        'Co-located Rust engine command "listDocuments" timed out after 20ms.',
      );
      const late = stub.answers.at(-1);
      if (!late) throw new Error("the stub prepared no answer");
      expect(isZeroed(late)).toBe(false);
      await waitUntil(() => isZeroed(late));
    } finally {
      await client.stop(true);
    }
  });
});
