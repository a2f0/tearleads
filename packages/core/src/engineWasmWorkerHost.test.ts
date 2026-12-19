import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  type CoreAsyncTransport,
  createEngineWasmHost,
  createEngineWasmWorkerHost,
  readRpcResponseSyncStatus,
} from "./engineWasm";
import {
  createBunSqliteAdapter,
  createMemoryBlobStore,
  loadEngineWasmModule,
} from "./engineWasm.testUtils";
import {
  ErrorCode,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import { PurgeContainerResponseSchema } from "./generated/tearleads/engine/v1/containers_pb";
import { RemoteAuthWorkflowResponseSchema } from "./generated/tearleads/engine/v1/remote_pb";
import {
  SyncStepRequestSchema,
  SyncStepResponseSchema,
} from "./generated/tearleads/engine/v1/sync_pb";
import {
  RealtimeState,
  SessionStanding,
  SyncHttpMethod,
  SyncLifecycle,
} from "./generated/tearleads/engine/v1/sync_types_pb";
import {
  GetVersionRequestSchema,
  GetVersionResponseSchema,
} from "./generated/tearleads/engine/v1/system_pb";
import { callCoreRpcAsync } from "./rpc";
import { encodeRpcRequestWire } from "./rpcWire";

const SYNC_STEP = "tearleads.engine.v1.EngineSyncService/SyncStep";
const GET_VERSION = "tearleads.engine.v1.EngineSystemService/GetVersion";

const SYNC_CONFIG = {
  apiOrigin: "https://api.example",
  appKind: "documents",
  deviceId: "dev-worker-host",
  userId: "alice",
} as const;

const SESSION = {
  issuedAtMs: 1_775_044_800_000,
  token: "tok-worker-host",
  userId: "alice",
} as const;

async function openHosts() {
  const wasmModule = await loadEngineWasmModule();
  const open = <T>(
    createHost: (
      options: Parameters<typeof createEngineWasmHost>[0],
    ) => T & { dispose(): void },
  ) => {
    const db = new Database(":memory:");
    const host = createHost({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      nowMs: () => 1_775_520_000_000,
      runtimePeerSeed: "worker-host-seed",
      wasmModule,
    });
    return {
      close() {
        host.dispose();
        db.close();
      },
      host,
    };
  };
  return {
    full: open(createEngineWasmHost),
    worker: open(createEngineWasmWorkerHost),
  };
}

function rpcPayload(payload: Uint8Array): Uint8Array {
  return toBinary(
    RpcResponseSchema,
    create(RpcResponseSchema, { result: { case: "payload", value: payload } }),
  );
}

/** A status that sends one request with a body. */
function statusWithBody(body: Uint8Array) {
  return {
    effects: [
      {
        effect: {
          case: "sendHttp" as const,
          value: {
            body,
            method: SyncHttpMethod.POST,
            requestId: 7n,
            url: "https://api.example/v1/upload",
          },
        },
      },
    ],
    lifecycle: SyncLifecycle.ACTIVE,
    realtimeState: RealtimeState.DISCONNECTED,
    sessionStanding: SessionStanding.USABLE,
  };
}

describe("createEngineWasmWorkerHost", () => {
  test("answers a forwarded frame as the full host does, and drives sync itself", async () => {
    const { full, worker } = await openHosts();
    try {
      full.host.migrateSchema();
      const migrate = encodeRpcRequestWire(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        new Uint8Array(0),
      );
      worker.host.callRawProto(migrate);

      const frame = () =>
        encodeRpcRequestWire(
          GET_VERSION,
          toBinary(GetVersionRequestSchema, create(GetVersionRequestSchema)),
        );
      expect(worker.host.callRawProto(frame())).toEqual(
        full.host.callRawProto(frame()),
      );
      expect(worker.host.version()).toEqual(full.host.version());
      expect(worker.host.listSliceRevisions()).toEqual(
        full.host.listSliceRevisions(),
      );

      expect(worker.host.syncInit(SYNC_CONFIG)).toEqual(
        full.host.syncInit(SYNC_CONFIG),
      );
      expect(worker.host.syncSetSession(SESSION)).toEqual(
        full.host.syncSetSession(SESSION),
      );
      const stepped = worker.host.syncStep();
      expect(stepped).toEqual(full.host.syncStep());
      expect(stepped.lifecycle).toBe("active");
      expect(worker.host.syncStatus().authenticated).toBe(true);
      expect(worker.host.syncSetOnline(false).lifecycle).toBe("active");
      expect(worker.host.syncLogout({ revokeSession: false }).lifecycle).toBe(
        "logged_out",
      );
      expect(worker.host.state.status).toBe("ready");
    } finally {
      worker.close();
      full.close();
    }
    expect(worker.host.state.status).toBe("disposed");
  });
});

describe("readRpcResponseSyncStatus", () => {
  test("reads the status a sync step answers with, as the typed call maps it", async () => {
    const { full, worker } = await openHosts();
    try {
      for (const host of [full.host, worker.host]) {
        host.callRawProto(
          encodeRpcRequestWire(
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            new Uint8Array(0),
          ),
        );
        host.syncInit(SYNC_CONFIG);
        host.syncSetSession(SESSION);
      }
      const response = worker.host.callRawProto(
        encodeRpcRequestWire(
          SYNC_STEP,
          toBinary(SyncStepRequestSchema, create(SyncStepRequestSchema)),
        ),
      );
      const status = readRpcResponseSyncStatus(response, 1);
      expect(status).toEqual(full.host.syncStep());
      expect(status?.effects.length).toBeGreaterThan(0);
    } finally {
      worker.close();
      full.close();
    }
  });

  test("copies bytes out of the response, so the caller may zero or transfer it", () => {
    const body = new TextEncoder().encode("request body the runner must send");
    const response = rpcPayload(
      toBinary(
        SyncStepResponseSchema,
        create(SyncStepResponseSchema, { status: statusWithBody(body) }),
      ),
    );
    const status = readRpcResponseSyncStatus(response, 1);
    response.fill(0);
    const effect = status?.effects[0];
    if (effect?.type !== "sendHttp") {
      throw new Error("expected a sendHttp effect");
    }
    expect(effect.body).toEqual(body);
  });

  test("reads the field it is asked for and nothing else", () => {
    const remote = rpcPayload(
      toBinary(
        PurgeContainerResponseSchema,
        create(PurgeContainerResponseSchema, {
          outcome: {
            case: "remoteSyncStatus",
            value: statusWithBody(new Uint8Array([1])),
          },
        }),
      ),
    );
    expect(readRpcResponseSyncStatus(remote, 2)?.lifecycle).toBe("active");
    expect(readRpcResponseSyncStatus(remote, 1)).toBeNull();

    const local = rpcPayload(
      toBinary(
        PurgeContainerResponseSchema,
        create(PurgeContainerResponseSchema, {
          outcome: { case: "local", value: {} },
        }),
      ),
    );
    expect(readRpcResponseSyncStatus(local, 2)).toBeNull();

    const workflow = rpcPayload(
      toBinary(
        RemoteAuthWorkflowResponseSchema,
        create(RemoteAuthWorkflowResponseSchema, {
          status: statusWithBody(new Uint8Array([2])),
        }),
      ),
    );
    expect(readRpcResponseSyncStatus(workflow, 1)?.effects).toHaveLength(1);
  });

  test("returns null for an error response and for one with no payload", () => {
    const failed = toBinary(
      RpcResponseSchema,
      create(RpcResponseSchema, {
        result: {
          case: "error",
          value: { code: ErrorCode.INVALID_ARGUMENT, message: "refused" },
        },
      }),
    );
    expect(readRpcResponseSyncStatus(failed, 1)).toBeNull();
    expect(readRpcResponseSyncStatus(new Uint8Array(0), 1)).toBeNull();
    expect(
      readRpcResponseSyncStatus(rpcPayload(new Uint8Array(0)), 1),
    ).toBeNull();
  });
});

describe("callCoreRpcAsync with a transport that transfers the request", () => {
  test("resolves when the envelope was moved to another thread", async () => {
    const { worker } = await openHosts();
    let moved: Uint8Array | undefined;
    let envelope: Uint8Array | undefined;
    const transport: CoreAsyncTransport = {
      async dispatch(requestBytes) {
        envelope = requestBytes;
        // What `postMessage(frame, [frame.buffer])` leaves the sender with.
        moved = structuredClone(requestBytes, {
          transfer: [requestBytes.buffer],
        });
        return worker.host.callRawProto(moved);
      },
    };
    try {
      const version = await callCoreRpcAsync(
        transport,
        GET_VERSION,
        GetVersionRequestSchema,
        GetVersionResponseSchema,
      );
      expect(version.tableCount).toBeGreaterThan(0);
      expect(envelope?.byteLength).toBe(0);
      expect(moved?.byteLength).toBeGreaterThan(0);
    } finally {
      worker.close();
    }
  });
});
