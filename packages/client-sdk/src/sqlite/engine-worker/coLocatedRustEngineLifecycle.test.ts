import { describe, expect, test } from "bun:test";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import {
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  transitionCoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-lifecycle-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-lifecycle",
};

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
 * `tearleads_engine_call` succeeds on call #1 (`version`) and traps via
 * `unreachable` on call #2.
 */
function buildTrappingEngineWasm(): WebAssembly.Module {
  const encStr = (s: string) => [s.length, ...new TextEncoder().encode(s)];
  const sec = (id: number, body: number[]) => [
    id,
    ...encUleb(body.length),
    ...body,
  ];
  const fnBody = (body: number[]) => [...encUleb(body.length), ...body];

  const versionJson = new TextEncoder().encode(
    JSON.stringify({
      ok: true,
      result: {
        registeredKinds: ["note"],
        schemaVersion: 25,
        tableCount: 74,
        version: "0.1.0",
      },
    }),
  );

  const typeSec = sec(
    1,
    [
      4, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 2, 0x7f,
      0x7f, 0, 0x60, 0, 1, 0x7f,
    ],
  );
  const funcSec = sec(3, [6, 0, 1, 2, 3, 3, 3]);
  const memSec = sec(5, [1, 0x00, 1]);
  const globalSec = sec(6, [1, 0x7f, 0x01, 0x41, 0x00, 0x0b]);
  const exportEntries: ReadonlyArray<[string, number, number]> = [
    ["memory", 0x02, 0],
    ["tearleads_engine_alloc", 0x00, 0],
    ["tearleads_engine_call", 0x00, 1],
    ["tearleads_engine_free", 0x00, 2],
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

  const callPrefix = [
    0, 0x23, 0x00, 0x45, 0x04, 0x7f, 0x41, 0x01, 0x24, 0x00, 0x41,
  ];
  const fnAlloc = fnBody([0, 0x41, ...encSleb(1024), 0x0b]);
  const fnCall = fnBody([
    ...callPrefix,
    ...encSleb(256),
    0x05,
    0x00,
    0x0b,
    0x0b,
  ]);
  const fnFree = fnBody([0, 0x0b]);
  const fnResLen = fnBody([0, 0x41, ...encSleb(versionJson.length), 0x0b]);
  const fnVerPtr = fnBody([0, 0x41, ...encSleb(256), 0x0b]);
  const fnVerLen = fnBody([0, 0x41, 5, 0x0b]);

  const codeSec = sec(10, [
    6,
    ...fnAlloc,
    ...fnCall,
    ...fnFree,
    ...fnResLen,
    ...fnVerPtr,
    ...fnVerLen,
  ]);
  const dataSec = sec(11, [
    1,
    0x00,
    0x41,
    ...encSleb(256),
    0x0b,
    ...encUleb(versionJson.length),
    ...versionJson,
  ]);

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

function createFakeDb(): CoLocatedSqliteDatabase {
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

function createTrackingBackend(hooks?: {
  readonly onOpen?: () => Promise<void>;
}): {
  readonly backend: CoLocatedDatabaseBackend;
  readonly counts: { opened: number; closed: number };
} {
  const counts = { closed: 0, opened: 0 };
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
        counts.closed += 1;
      }
    },
  };
  return { backend, counts };
}

function createScopeBridge(
  host: ReturnType<typeof createCoLocatedRustEngineWorkerHost>,
) {
  const workerSide = new EventTarget();
  let nextId = 1;
  const pending = new Map<
    number,
    (response: CoLocatedRustEngineResponse) => void
  >();

  const detach = host.attach({
    addEventListener(type, listener) {
      workerSide.addEventListener(type, (event) => {
        if (event instanceof MessageEvent) {
          listener(event);
        }
      });
    },
    postMessage(response) {
      const resolvePending = pending.get(response.id);
      if (resolvePending) {
        pending.delete(response.id);
        resolvePending(response);
      }
    },
  });

  function postRaw(data: unknown): void {
    workerSide.dispatchEvent(new MessageEvent("message", { data }));
  }

  function send<
    TReq extends CoLocatedRustEngineRequest extends infer R
      ? R extends { readonly id: number }
        ? Omit<R, "id">
        : never
      : never,
  >(request: TReq): Promise<CoLocatedRustEngineResponse> {
    const id = nextId++;
    const envelope = { ...request, id } as CoLocatedRustEngineRequest;
    return new Promise<CoLocatedRustEngineResponse>((resolve) => {
      pending.set(id, resolve);
      queueMicrotask(() => {
        postRaw(envelope);
      });
    });
  }

  return { detach, postRaw, send };
}

const trappingModule = buildTrappingEngineWasm();

describe("coLocatedRustEngineWorker lifecycle and failure handling", () => {
  test("rejects commands before open, recovers from WASM trap, and closes DB on dispose", async () => {
    const { backend, counts } = createTrackingBackend();
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: trappingModule,
    });
    const beforeOpen = await host.dispatch({ id: 1, method: "version" });
    expect(beforeOpen.ok).toBe(false);
    expect(host.state.status).toBe("closed");

    const worker = createScopeBridge(host);
    const opened = await worker.send({
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(opened.ok).toBe(true);
    expect(host.state.status).toBe("open");
    if (host.state.status === "open") {
      const unchanged = transitionCoLocatedRustEngineWorkerState(host.state, {
        db: createFakeDb(),
        engine: host.state.engine,
        ownedBlobs: null,
        scopeKey: "other-scope",
        type: "OPENED",
      });
      expect(unchanged).toBe(host.state);
    }

    // Malformed messages with a numeric id + known method get an error reply instead of silence.
    const malformedReplies: CoLocatedRustEngineResponse[] = [];
    const replyWorkerSide = new EventTarget();
    const detachMalformed = host.attach({
      addEventListener(type, listener) {
        replyWorkerSide.addEventListener(type, (event) => {
          if (event instanceof MessageEvent) {
            listener(event);
          }
        });
      },
      postMessage(response) {
        malformedReplies.push(response);
      },
    });
    replyWorkerSide.dispatchEvent(
      new MessageEvent("message", {
        data: { id: 998, method: "exportBackup" },
      }),
    );
    replyWorkerSide.dispatchEvent(
      new MessageEvent("message", { data: { id: 999, method: "open" } }),
    );
    detachMalformed();
    expect(malformedReplies).toEqual([
      {
        error: "Invalid co-located Rust engine request payload.",
        id: 998,
        ok: false,
      },
      {
        error: "Invalid co-located Rust engine request payload.",
        id: 999,
        ok: false,
      },
    ]);
    expect(host.state.status).toBe("open");
    expect(counts.closed).toBe(0);

    const trapped = await worker.send({ method: "migrateSchema" });
    expect(trapped.ok).toBe(false);
    expect(host.state.status).toBe("failed");
    expect(counts.closed).toBe(1);

    const whileFailed = await worker.send({ method: "version" });
    expect(whileFailed.ok).toBe(false);

    const reopened = await worker.send({
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(reopened.ok).toBe(true);
    expect(host.state.status).toBe("open");

    worker.detach();
    host.dispose();
    await Promise.resolve();
    expect(host.state.status).toBe("disposed");
    expect(counts.opened).toBe(2);
    expect(counts.closed).toBe(2);
  });

  test("closes DB on open failure, persistent open without blobs, and static blobs reused across scopeKeys", async () => {
    const throwingTrack = createTrackingBackend();
    const hostThrow = createCoLocatedRustEngineWorkerHost({
      backend: throwingTrack.backend,
      blobs: () => {
        throw new Error("blob init failed");
      },
      wasmModule: trappingModule,
    });
    const failedOpen = await hostThrow.dispatch({
      id: 1,
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(failedOpen.ok).toBe(false);
    expect(hostThrow.state.status).toBe("closed");
    expect(throwingTrack.counts).toEqual({ closed: 1, opened: 1 });

    // Persistent `opfs-sahpool` open without explicit blobs fails BEFORE opening DB.
    const persistentTrack = createTrackingBackend();
    const hostPersistent = createCoLocatedRustEngineWorkerHost({
      backend: persistentTrack.backend,
      wasmModule: trappingModule,
    });
    const persistentResp = await hostPersistent.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
    });
    expect(persistentResp.ok).toBe(false);
    expect(persistentTrack.counts).toEqual({ closed: 0, opened: 0 });

    // Static EngineWasmBlobStore refuses cross-scope reuse, and delete invokes deleteBlobs.
    const sharedTrack = createTrackingBackend();
    const deletedScopes: string[] = [];
    const hostShared = createCoLocatedRustEngineWorkerHost({
      backend: sharedTrack.backend,
      blobs: createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    const firstScope = await hostShared.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-A" },
    });
    expect(firstScope.ok).toBe(true);
    const secondScope = await hostShared.dispatch({
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-B" },
    });
    expect(secondScope.ok).toBe(false);
    const deleted = await hostShared.dispatch({ id: 3, method: "delete" });
    expect(deleted.ok).toBe(true);
    expect(deletedScopes).toEqual(["scope-A"]);
    expect(sharedTrack.counts).toEqual({ closed: 1, opened: 1 });

    // Failed open on static blobs does NOT pin staticBlobsScopeKey to the failed scope.
    let failFirstOpen = true;
    const retryTrack = createTrackingBackend({
      onOpen: async () => {
        if (failFirstOpen) {
          failFirstOpen = false;
          throw new Error("transient open failure");
        }
      },
    });
    const hostRetry = createCoLocatedRustEngineWorkerHost({
      backend: retryTrack.backend,
      blobs: createInMemoryEngineBlobStore(),
      wasmModule: trappingModule,
    });
    const failedFirst = await hostRetry.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-failed" },
    });
    expect(failedFirst.ok).toBe(false);
    const succeededOther = await hostRetry.dispatch({
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-other" },
    });
    expect(succeededOther.ok).toBe(true);
    hostRetry.dispose();
  });

  test("dispose() during pending backend.open closes the late-arriving DB and never enters open", async () => {
    const openGate: {
      release: (() => void) | null;
      notifyEntered: (() => void) | null;
    } = { notifyEntered: null, release: null };
    const enteredOpen = new Promise<void>((resolve) => {
      openGate.notifyEntered = resolve;
    });
    const { backend, counts } = createTrackingBackend({
      onOpen: async () => {
        openGate.notifyEntered?.();
        await new Promise<void>((resolve) => {
          openGate.release = resolve;
        });
      },
    });
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: trappingModule,
    });
    const pendingOpen = host.dispatch({
      id: 1,
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    await enteredOpen;
    host.dispose();
    expect(host.state.status).toBe("disposed");
    openGate.release?.();
    const pendingResult = await pendingOpen;
    expect(pendingResult.ok).toBe(false);
    expect(host.state.status).toBe("disposed");
    expect(counts).toEqual({ closed: 1, opened: 1 });
  });
});
