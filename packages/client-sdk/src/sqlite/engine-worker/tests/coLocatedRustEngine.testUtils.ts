import {
  type CreateCoLocatedRustEngineWorkerHostOptions,
  createCoLocatedRustEngineWorkerHost,
} from "../coLocatedRustEngineWorker";
import { createCoLocatedRustWorkerCommandRunner } from "../coLocatedRustWorkerCommandRunner";
import {
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResponse,
  isCoLocatedRustWorkerStarted,
} from "../coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedSqliteDatabase,
} from "../protocol";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResponse,
} from "../protocol/coLocatedRustEngineProtocol";
import type { WithoutRequestId } from "../protocol/engineMessageTypes";

function encUleb(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) {
      b |= 0x80;
    }
    out.push(b);
  } while (v !== 0);
  return out;
}

function encSleb(n: number): number[] {
  const out: number[] = [];
  let v = n;
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

/**
 * Minimal valid WASM module matching the 6 `tearleads_engine_*` exports where
 * `tearleads_engine_proto_call` returns scripted `RpcResponse` frames on calls
 * `0..responses.length - 1` and traps via `unreachable` on the next call.
 */
export function buildScriptedTrappingEngineWasm(
  responses: ReadonlyArray<Uint8Array>,
): WebAssembly.Module {
  const encStr = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const sec = (id: number, body: number[]) => [
    id,
    ...encUleb(body.length),
    ...body,
  ];
  const fnBody = (body: number[]) => [...encUleb(body.length), ...body];

  const typeSec = sec(
    1,
    [
      4, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 2, 0x7f,
      0x7f, 0, 0x60, 0, 1, 0x7f,
    ],
  );
  const funcSec = sec(3, [6, 0, 1, 2, 3, 3, 3]);
  const memSec = sec(5, [1, 0x00, 1]);
  const globalSec = sec(
    6,
    [2, 0x7f, 0x01, 0x41, 0x00, 0x0b, 0x7f, 0x01, 0x41, 0x00, 0x0b],
  );
  const exportEntries: ReadonlyArray<[string, number, number]> = [
    ["memory", 0x02, 0],
    ["tearleads_engine_alloc", 0x00, 0],
    ["tearleads_engine_free", 0x00, 2],
    ["tearleads_engine_proto_call", 0x00, 1],
    ["tearleads_engine_result_len", 0x00, 3],
    ["tearleads_engine_version_ptr", 0x00, 4],
    ["tearleads_engine_version_len", 0x00, 5],
  ];
  const exportSec = sec(7, [
    exportEntries.length,
    ...exportEntries.flatMap(([name, kind, idx]) => [
      ...encStr(name),
      kind,
      idx,
    ]),
  ]);

  const dataSegments: number[][] = [];
  const offsets: number[] = [];
  let cursor = 256;
  for (const resp of responses) {
    offsets.push(cursor);
    dataSegments.push([
      0x00,
      0x41,
      ...encSleb(cursor),
      0x0b,
      ...encUleb(resp.length),
      ...resp,
    ]);
    cursor += resp.length + 8;
  }
  const versionStr = Array.from(new TextEncoder().encode("0.1.0"));
  dataSegments.push([
    0x00,
    0x41,
    0x00,
    0x0b,
    ...encUleb(versionStr.length),
    ...versionStr,
  ]);

  const callInstrs: number[] = [0];
  for (let idx = 0; idx < responses.length; idx += 1) {
    const resp = responses[idx];
    const ptr = offsets[idx];
    if (!resp || ptr === undefined) continue;
    callInstrs.push(
      0x23,
      0x00,
      0x41,
      ...encSleb(idx),
      0x46,
      0x04,
      0x7f,
      0x41,
      ...encSleb(idx + 1),
      0x24,
      0x00,
      0x41,
      ...encSleb(resp.length),
      0x24,
      0x01,
      0x41,
      ...encSleb(ptr),
      0x05,
    );
  }
  callInstrs.push(0x00);
  for (let idx = 0; idx < responses.length; idx += 1) callInstrs.push(0x0b);
  callInstrs.push(0x0b);

  const codeSec = sec(10, [
    6,
    ...fnBody([0, 0x41, ...encSleb(2048), 0x0b]),
    ...fnBody(callInstrs),
    ...fnBody([0, 0x0b]),
    ...fnBody([0, 0x23, 0x01, 0x0b]),
    ...fnBody([0, 0x41, 0x00, 0x0b]),
    ...fnBody([0, 0x41, ...encSleb(versionStr.length), 0x0b]),
  ]);
  const dataSec = sec(11, [dataSegments.length, ...dataSegments.flat()]);

  return new WebAssembly.Module(
    new Uint8Array([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...typeSec,
      ...funcSec,
      ...memSec,
      ...globalSec,
      ...exportSec,
      ...codeSec,
      ...dataSec,
    ]),
  );
}

/**
 * Minimal valid WASM module matching the 6 `tearleads_engine_*` exports where
 * `tearleads_engine_proto_call` returns valid Protobuf `RpcResponse` payloads
 * on calls #1 (`InstallBlobKey`) and #2 (`GetVersion`), and traps via
 * `unreachable` on call #3.
 */
export function buildTrappingEngineWasm(): WebAssembly.Module {
  const encStr = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const wrapRpcPayload = (payload: number[]): Uint8Array =>
    new Uint8Array([0x0a, ...encUleb(payload.length), ...payload]);
  const installResp = wrapRpcPayload([0x08, 0x01]);
  const versionResp = wrapRpcPayload([
    0x0a,
    ...encStr("0.1.0"),
    0x10,
    25,
    0x18,
    74,
    0x22,
    ...encStr("note"),
  ]);
  return buildScriptedTrappingEngineWasm([installResp, versionResp]);
}

export function createFakeDb(): CoLocatedSqliteDatabase {
  return {
    changes: () => 0,
    close: () => {},
    exec: () => [],
    prepare: () => ({
      bind: () => {},
      finalize: () => {},
      reset: () => {},
      step: () => false,
    }),
  };
}

export function createTrackingBackend(hooks?: {
  readonly onOpen?: () => Promise<void>;
}): {
  readonly backend: CoLocatedDatabaseBackend;
  readonly counts: { opened: number; closed: number; deleted: number };
} {
  let deletedDbs = 0;
  const counts = { closed: 0, deleted: 0, opened: 0 };
  const backend: CoLocatedDatabaseBackend = {
    async open() {
      counts.opened += 1;
      await hooks?.onOpen?.();
      return createFakeDb();
    },
    async close(db) {
      if (db !== null) {
        counts.closed += 1;
      }
    },
    async delete(db) {
      if (db !== null) {
        deletedDbs += 1;
        counts.deleted = deletedDbs;
        counts.closed += 1;
      }
    },
  };
  return { backend, counts };
}

/** A host on a tracking backend that records each blob scope it purges. */
export function createPurgeTrackingHost(
  options: Pick<
    CreateCoLocatedRustEngineWorkerHostOptions,
    "blobs" | "wasmModule"
  >,
  hooks?: Parameters<typeof createTrackingBackend>[0],
) {
  const deletedScopes: string[] = [];
  const { backend, counts } = createTrackingBackend(hooks);
  const host = createCoLocatedRustEngineWorkerHost({
    ...options,
    backend,
    deleteBlobs(scopeKey) {
      deletedScopes.push(scopeKey);
    },
  });
  return { counts, deletedScopes, host };
}

type WorkerHost = ReturnType<typeof createCoLocatedRustEngineWorkerHost>;

/** A command or lifecycle request, numbered or not. */
type EngineRequestInput = WithoutRequestId<CoLocatedRustEngineRequest> & {
  readonly id?: number;
};

type PostToWorker = (
  request: CoLocatedRustWorkerRequest,
) => Promise<CoLocatedRustWorkerResponse>;

/**
 * What a real `postMessage` delivers: a structured clone made when the
 * message is posted, with each transferred buffer detached from the sender.
 */
export function postedCopy<T>(message: T, transfer?: Transferable[]): T {
  return structuredClone(
    message,
    transfer && transfer.length > 0 ? { transfer } : undefined,
  );
}

/**
 * Runs engine requests the way the leader tab does: lifecycle requests go to
 * the worker as they are, and every command through the production
 * {@link createCoLocatedRustWorkerCommandRunner}, which encodes it into
 * frames. The answer has the shape the command resolves to in the tab.
 */
function createEngineRequestDispatcher(
  post: PostToWorker,
  runtimePeerSeed?: string,
): (request: EngineRequestInput) => Promise<CoLocatedRustEngineResponse> {
  let nextFrameId = 1_000_000;
  const runner = createCoLocatedRustWorkerCommandRunner({
    runtimePeerSeed,
    async send(body) {
      const id = nextFrameId++;
      const response = await post({ ...body, id });
      if (!response.ok) {
        throw new Error(response.error);
      }
      return response.payload;
    },
  });
  return async (request) => {
    const id = request.id ?? 0;
    if (
      request.method === "open" ||
      request.method === "close" ||
      request.method === "delete"
    ) {
      const response = await post({ ...request, id });
      if (!response.ok) {
        return response;
      }
      if (
        response.payload.kind !== "opened" &&
        response.payload.kind !== "closed" &&
        response.payload.kind !== "deleted"
      ) {
        throw new Error(`unexpected lifecycle answer ${response.payload.kind}`);
      }
      return { id, ok: true, payload: response.payload };
    }
    try {
      return { id, ok: true, payload: await runner.run(request) };
    } catch (error: unknown) {
      return {
        error: error instanceof Error ? error.message : String(error),
        id,
        ok: false,
      };
    }
  };
}

const hostDispatchers = new WeakMap<
  WorkerHost,
  ReturnType<typeof createEngineRequestDispatcher>
>();

/** Sends one engine request to `host` as the leader tab would. */
export function dispatchEngineRequest(
  host: WorkerHost,
  request: EngineRequestInput,
): Promise<CoLocatedRustEngineResponse> {
  let dispatcher = hostDispatchers.get(host);
  if (!dispatcher) {
    dispatcher = createEngineRequestDispatcher((workerRequest) =>
      host.dispatch(workerRequest),
    );
    hostDispatchers.set(host, dispatcher);
  }
  return dispatcher(request);
}

/** Whether `host` answered one engine request without an error. */
export async function engineAccepts(
  host: WorkerHost,
  request: EngineRequestInput,
): Promise<boolean> {
  return (await dispatchEngineRequest(host, request)).ok;
}

export function createScopeBridge(host: WorkerHost) {
  const workerSide = new EventTarget();
  let sentCount = 0;
  let inboundMessages = 0;
  let outboundPostMessages = 0;
  let frameAnswers = 0;
  let transferredFrameAnswers = 0;
  const pending = new Map<
    number,
    (response: CoLocatedRustWorkerResponse) => void
  >();

  const detach = host.attach({
    addEventListener(type, listener) {
      workerSide.addEventListener(type, (event) => {
        if (event instanceof MessageEvent) {
          inboundMessages += 1;
          listener(event);
        }
      });
    },
    postMessage(message, transfer) {
      if (isCoLocatedRustWorkerStarted(message)) return;
      outboundPostMessages += 1;
      if ("event" in message) {
        return;
      }
      if (message.ok && message.payload.kind === "rawProto") {
        frameAnswers += 1;
        if (
          transfer?.length === 1 &&
          transfer[0] === message.payload.bytes.buffer
        ) {
          transferredFrameAnswers += 1;
        }
      }
      const response = postedCopy(message, transfer);
      const resolvePending = pending.get(response.id);
      if (resolvePending) {
        pending.delete(response.id);
        resolvePending(response);
      }
    },
  });

  /** Posts one message to the worker, as raw as it goes on the wire. */
  function post(
    request: CoLocatedRustWorkerRequest,
  ): Promise<CoLocatedRustWorkerResponse> {
    sentCount += 1;
    const envelope = postedCopy(request);
    return new Promise<CoLocatedRustWorkerResponse>((resolve) => {
      pending.set(request.id, resolve);
      queueMicrotask(() => {
        workerSide.dispatchEvent(
          new MessageEvent("message", { data: envelope }),
        );
      });
    });
  }

  let nextId = 1;
  const dispatch = createEngineRequestDispatcher(post);

  return {
    detach,
    getInboundMessages: () => inboundMessages,
    getOutboundPostMessages: () => outboundPostMessages,
    getSentCount: () => sentCount,
    /** Encoded answers the worker posted, and how many it moved to the tab. */
    getFrameAnswers: () => frameAnswers,
    getTransferredFrameAnswers: () => transferredFrameAnswers,
    post,
    /** Sends one engine request as the leader tab would. */
    send: (request: WithoutRequestId<CoLocatedRustEngineRequest>) =>
      dispatch({ ...request, id: nextId++ }),
  };
}
