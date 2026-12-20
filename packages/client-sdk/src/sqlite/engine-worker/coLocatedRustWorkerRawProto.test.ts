import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  type AsyncEngineHost,
  createAsyncEngineHost,
} from "@tearleads/core/engine-wasm";
import {
  pbBytes,
  pbStr,
  pbVarintField,
  rpcErr,
} from "../../engine/engineProtoWire.testUtils";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import { dispatchEngineRequest } from "./coLocatedRustEngine.testUtils";
import { createCoLocatedRustEngineWorkerHost } from "./coLocatedRustEngineWorker";
import {
  type CoLocatedRustWorkerMessage,
  isCoLocatedRustWorkerStarted,
} from "./coLocatedRustWorkerProtocol";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const ENGINE_WASM_URL = new URL(
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
  import.meta.url,
);

const OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-raw-proto-test",
  key: "9".repeat(64),
  persistence: "memory",
  scopeKey: "scope-raw-proto",
};

const SYSTEM = "tearleads.engine.v1.EngineSystemService/";

/** The frame the tab would send for one engine call. */
async function frameOf(
  call: (engine: AsyncEngineHost) => Promise<unknown>,
): Promise<Uint8Array> {
  let captured: Uint8Array | null = null;
  const engine = createAsyncEngineHost({
    async dispatch(requestBytes) {
      captured = requestBytes.slice();
      return rpcErr(3, "captured");
    },
  });
  await call(engine).catch(() => undefined);
  if (captured === null) {
    throw new Error("the call sent no frame");
  }
  return captured;
}

function isZeroed(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes.every((byte) => byte === 0);
}

async function openHost(
  options: { readonly allowLocalSeeding?: boolean } = {},
) {
  const host = createCoLocatedRustEngineWorkerHost({
    ...options,
    backend: realSqliteWasmBackend,
    wasmModule: new Uint8Array(await readFile(ENGINE_WASM_URL)),
  });
  const opened = await host.dispatch({
    id: 1,
    method: "open",
    options: OPEN_OPTIONS,
  });
  if (!opened.ok) {
    throw new Error(opened.error);
  }
  const migrated = await dispatchEngineRequest(host, {
    method: "migrateSchema",
  });
  if (!migrated.ok) {
    throw new Error(migrated.error);
  }
  return host;
}

const INVALID = (id: number): CoLocatedRustWorkerMessage => ({
  error: "Invalid co-located Rust engine request payload.",
  id,
  ok: false,
});

/** What an open worker posts back for one message it is sent. */
async function repliesToMessage(
  data: unknown,
): Promise<CoLocatedRustWorkerMessage[]> {
  const host = await openHost();
  const workerSide = new EventTarget();
  const replies: CoLocatedRustWorkerMessage[] = [];
  const detach = host.attach({
    addEventListener(type, listener) {
      workerSide.addEventListener(type, (event) => {
        if (event instanceof MessageEvent) listener(event);
      });
    },
    postMessage(message) {
      if (!isCoLocatedRustWorkerStarted(message)) replies.push(message);
    },
  });
  try {
    workerSide.dispatchEvent(new MessageEvent("message", { data }));
    return replies;
  } finally {
    detach();
    host.dispose();
  }
}

describe("engine worker forwarded frames", () => {
  test("runs a frame, answers with a frame, and zeroes the request", async () => {
    const host = await openHost();
    try {
      const request = await frameOf((engine) => engine.version());
      const response = await host.dispatch({
        bytes: request,
        id: 10,
        method: "rawProto",
      });
      expect(response.ok).toBe(true);
      if (!response.ok || response.payload.kind !== "rawProto") {
        throw new Error("expected a frame");
      }
      // RpcResponse.payload (field 1) holding a GetVersionResponse.
      expect(response.payload.bytes[0]).toBe(0x0a);
      expect(response.payload.bytes.byteLength).toBeGreaterThan(2);
      expect(isZeroed(request)).toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("refuses the calls that belong to the worker, without running them", async () => {
    const host = await openHost();
    try {
      const frames = [
        await frameOf((engine) => engine.syncSetOnline(false)),
        await frameOf((engine) => engine.syncLogout()),
        await frameOf((engine) =>
          engine.syncInit({
            apiOrigin: "https://api.example",
            deviceId: "d-1",
            userId: "u-1",
          }),
        ),
        await frameOf((engine) => engine.syncOnWsOpen()),
        await frameOf((engine) => engine.syncOnTimer(1)),
        await frameOf((engine) => engine.syncDeliverHttpError(1, "forged")),
        // InstallBlobKey { blob_key, blob_namespace, allow_local_seeding }.
        new Uint8Array([
          ...pbStr(1, `${SYSTEM}InstallBlobKey`),
          ...pbBytes(2, [
            ...pbBytes(1, new Array<number>(32).fill(7)),
            ...pbStr(2, "forged-namespace"),
            ...pbVarintField(3, 1),
          ]),
        ]),
        new Uint8Array(pbStr(1, `${SYSTEM}ClearSession`)),
      ];
      for (const bytes of frames) {
        const response = await host.dispatch({
          bytes,
          id: 20,
          method: "rawProto",
        });
        expect(response.ok).toBe(false);
        if (!response.ok) {
          expect(response.error).toMatch(/belongs to the engine worker/);
        }
        expect(isZeroed(bytes)).toBe(true);
      }
      // The engine never saw them: the worker's own sync control still finds
      // sync not started, and the blob key the worker installed still reads.
      const status = await host.dispatch({ id: 21, method: "syncStatus" });
      expect(status.ok).toBe(false);
      const written = await dispatchEngineRequest(host, {
        bytes: new TextEncoder().encode("still the first key"),
        method: "writeBlob",
        storageKey: "raw-proto-blob",
      });
      expect(written.ok).toBe(true);
      const read = await dispatchEngineRequest(host, {
        method: "readBlob",
        storageKey: "raw-proto-blob",
      });
      expect(read.ok && read.payload.kind === "blobRead").toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("refuses a frame that hides a worker call behind an allowed one", async () => {
    const host = await openHost();
    try {
      // Protobuf keeps the last of two `method` fields, so the engine would
      // run InstallBlobKey while a reader of the first field saw GetVersion.
      const bytes = new Uint8Array([
        ...pbStr(1, `${SYSTEM}GetVersion`),
        ...pbStr(1, `${SYSTEM}InstallBlobKey`),
        ...pbBytes(2, [
          ...pbBytes(1, new Array<number>(32).fill(7)),
          ...pbStr(2, "forged-namespace"),
          ...pbVarintField(3, 1),
        ]),
      ]);
      const response = await host.dispatch({
        bytes,
        id: 30,
        method: "rawProto",
      });
      expect(response.ok).toBe(false);
      if (!response.ok) {
        expect(response.error).toMatch(/one RpcRequest method and payload/);
      }
      expect(isZeroed(bytes)).toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("gates local seeding on how the worker was started, not on the frame", async () => {
    const seedFrame = () =>
      frameOf((engine) =>
        engine.seedLocalSyncRefusals({
          organizationId: "org-seed",
          rootId: "root-seed",
          signingPrivateKeyBase64: "AAAA",
        }),
      );
    const closed = await openHost();
    try {
      const refused = await closed.dispatch({
        bytes: await seedFrame(),
        id: 40,
        method: "rawProto",
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error).toBe(
          "Local seeding command 'seedLocalSyncRefusals' is disabled on this engine transport; opt in via allowLocalSeeding: true.",
        );
      }
    } finally {
      closed.dispose();
    }
    const optedIn = await openHost({ allowLocalSeeding: true });
    try {
      const forwarded = await optedIn.dispatch({
        bytes: await seedFrame(),
        id: 41,
        method: "rawProto",
      });
      // The frame reached the engine, which answers in a frame of its own.
      expect(forwarded.ok).toBe(true);
    } finally {
      optedIn.dispose();
    }
  });

  test("moves the answer to the tab and zeroes what the worker still holds", async () => {
    const host = await openHost();
    const workerSide = new EventTarget();
    const posts: {
      readonly message: CoLocatedRustWorkerMessage;
      readonly transfer: ReadonlyArray<Transferable>;
      readonly hadBytes: boolean;
    }[] = [];
    let failNextPost = false;
    const detach = host.attach({
      addEventListener(type, listener) {
        workerSide.addEventListener(type, (event) => {
          if (event instanceof MessageEvent) listener(event);
        });
      },
      // Unlike a real scope this one keeps the buffer attached, so the bytes
      // the worker still holds after posting stay visible to the test.
      postMessage(message, transfer) {
        if (isCoLocatedRustWorkerStarted(message)) return;
        if (failNextPost) {
          failNextPost = false;
          throw new Error("DataCloneError");
        }
        posts.push({
          hadBytes:
            "ok" in message &&
            message.ok &&
            message.payload.kind === "rawProto" &&
            message.payload.bytes.some((byte) => byte !== 0),
          message,
          transfer: transfer ?? [],
        });
      },
    });
    const send = async (id: number) => {
      workerSide.dispatchEvent(
        new MessageEvent("message", {
          data: {
            bytes: await frameOf((engine) => engine.version()),
            id,
            method: "rawProto",
          },
        }),
      );
      for (
        let tick = 0;
        tick < 20 &&
        !posts.some((p) => "id" in p.message && p.message.id === id);
        tick += 1
      ) {
        await Promise.resolve();
      }
    };
    try {
      await send(50);
      const answered = posts[0];
      if (
        !answered ||
        !("ok" in answered.message) ||
        !answered.message.ok ||
        answered.message.payload.kind !== "rawProto"
      ) {
        throw new Error("expected a frame");
      }
      expect(answered.hadBytes).toBe(true);
      expect(answered.transfer).toEqual([
        answered.message.payload.bytes.buffer,
      ]);
      expect(isZeroed(answered.message.payload.bytes)).toBe(true);

      // An answer that cannot be posted is reported, and nothing is posted
      // in its place but the error.
      failNextPost = true;
      await send(51);
      expect(posts[1]?.message).toEqual({
        error: "DataCloneError",
        id: 51,
        ok: false,
      });
    } finally {
      detach();
      host.dispose();
    }
  });

  test("drops the signed-out session's requests once the engine accepts a logout frame", async () => {
    const sent: { readonly path: string; readonly signal: AbortSignal }[] = [];
    /** Whether the first request was already aborted when each later one began. */
    const firstAbortedWhenSent: boolean[] = [];
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_775_044_800_000,
      syncNetwork: {
        createWebSocket: () => {
          throw new Error("no socket in this test");
        },
        fetchImpl(url, init) {
          const signal = init?.signal;
          if (!signal) throw new Error("request sent without a signal");
          const first = sent[0];
          if (first) firstAbortedWhenSent.push(first.signal.aborted);
          sent.push({ path: new URL(url).pathname, signal });
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          });
        },
      },
      wasmModule: new Uint8Array(await readFile(ENGINE_WASM_URL)),
    });
    const settle = async () => {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    };
    try {
      for (const request of [
        { method: "open", options: OPEN_OPTIONS },
        { method: "migrateSchema" },
        {
          config: {
            apiOrigin: "https://api.example",
            appKind: "documents",
            deviceId: "d-1",
            userId: "u-1",
          },
          method: "syncStart",
          session: {
            issuedAtMs: 1_775_044_800_000,
            token: "tok-1",
            userId: "u-1",
          },
        },
      ] as const) {
        const answer = await dispatchEngineRequest(host, request);
        expect([request.method, answer.ok]).toEqual([request.method, true]);
      }
      await settle();
      // The session's first request is in flight and never answered.
      expect(sent.map(({ path }) => path)).toEqual(["/auth/ws-ticket"]);

      const signedOut = await dispatchEngineRequest(host, {
        input: { operation: "logout" },
        method: "remoteAuthWorkflow",
      });
      expect(signedOut.ok).toBe(true);
      await settle();
      expect(sent.map(({ path }) => path)).toEqual([
        "/auth/ws-ticket",
        "/auth/logout",
      ]);
      // The worker aborted it before it sent the sign-out's own request.
      expect(firstAbortedWhenSent).toEqual([true]);
    } finally {
      host.dispose();
    }
  });

  test("refuses a frame in shared memory, which could change after the check", async () => {
    const frame = await frameOf((engine) => engine.version());
    const shared = new Uint8Array(new SharedArrayBuffer(frame.byteLength));
    shared.set(frame);
    expect(
      await repliesToMessage({ bytes: shared, id: 70, method: "rawProto" }),
    ).toEqual([INVALID(70)]);
  });

  test("zeroes the frame of a message it refuses to read", async () => {
    const bytes = await frameOf((engine) => engine.version());
    expect(
      await repliesToMessage({
        bytes,
        id: 60,
        method: "rawProto",
        signsOut: "yes",
      }),
    ).toEqual([INVALID(60)]);
    expect(isZeroed(bytes)).toBe(true);
  });
});
