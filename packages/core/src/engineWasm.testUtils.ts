import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  CodeGeneratorRequestSchema,
  CodeGeneratorResponseSchema,
  type FileDescriptorProto,
  file_google_protobuf_descriptor,
} from "@bufbuild/protobuf/wkt";
import {
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
} from "./engineProtoBillingClients";
import {
  type CreateEngineWasmHostOptions,
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmHost,
  type EngineWasmSqliteDatabase,
} from "./engineWasm";
import {
  type ErrorCode,
  file_tearleads_core_v1_rpc,
} from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";

export const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../pkg/engine/tearleads_engine_wasm.wasm",
);

let cachedEngineWasmModule: Promise<WebAssembly.Module> | undefined;

export function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedEngineWasmModule) {
    cachedEngineWasmModule = readFile(ENGINE_WASM_PATH).then(
      (bytes) => new WebAssembly.Module(new Uint8Array(bytes)),
    );
  }
  return cachedEngineWasmModule;
}

export async function openMemoryEngineWasmHost(
  overrides: Partial<
    Omit<CreateEngineWasmHostOptions, "blobs" | "database" | "wasmModule">
  > = {},
): Promise<{
  readonly close: () => void;
  readonly db: Database;
  readonly host: EngineWasmHost;
}> {
  const wasmModule = await loadEngineWasmModule();
  const db = new Database(":memory:");
  const host = createEngineWasmHost({
    blobs: createMemoryBlobStore(),
    database: createBunSqliteAdapter(db),
    nowMs: () => 1_775_520_000_000,
    ...overrides,
    wasmModule,
  });
  return {
    close() {
      host.dispose();
      db.close();
    },
    db,
    host,
  };
}

export function captureCoreErrorCode(fn: () => void): ErrorCode {
  let caught: unknown;
  try {
    fn();
  } catch (err: unknown) {
    caught = err;
  }
  if (!(caught instanceof TearleadsCoreError)) {
    throw new Error(
      `Expected TearleadsCoreError, got: ${caught instanceof Error ? caught.message : String(caught)}`,
    );
  }
  return caught.code;
}

export function runProtocGenTearleads(
  targetProto: FileDescriptorProto,
): string {
  const reqBytes = toBinary(
    CodeGeneratorRequestSchema,
    create(CodeGeneratorRequestSchema, {
      fileToGenerate: [targetProto.name],
      parameter: "target=ts,import_extension=none",
      protoFile: [
        file_google_protobuf_descriptor.proto,
        file_tearleads_core_v1_rpc.proto,
        targetProto,
      ],
    }),
  );
  const proc = Bun.spawnSync(
    ["bun", resolve(import.meta.dir, "../scripts/protocGenTearleads.ts")],
    { stderr: "pipe", stdin: reqBytes, stdout: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `protocGenTearleads failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  const resp = fromBinary(CodeGeneratorResponseSchema, proc.stdout);
  if (resp.error) {
    throw new Error(`protocGenTearleads error: ${resp.error}`);
  }
  return resp.file[0]?.content ?? "";
}

export function activeStripeBillingRequest(organizationId: string) {
  return {
    billing: {
      activeMemberCount: 1n,
      assignedSeatCount: 1n,
      assignedUserIds: ["u-1"],
      canCancelDirectly: true,
      currentUserHasSyncSeat: true,
      organizationId,
      seatCount: 5n,
      status: OrganizationBillingStatus.ACTIVE,
      subscriptionSource: OrganizationBillingSubscriptionSource.STRIPE,
    },
    nowMs: 1_775_520_000_000n,
  };
}

type SqliteBindParam = string | number | bigint | Uint8Array | null;

function toSqliteBindings(
  raw: ReadonlyArray<unknown> | undefined,
): SqliteBindParam[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const out: SqliteBindParam[] = [];
  for (const value of raw) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array
    ) {
      out.push(value);
    } else {
      throw new TypeError(`Unsupported SQLite bind value: ${typeof value}`);
    }
  }
  return out;
}

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
    exec(sql, options) {
      const stmt = db.query(sql);
      const bindings = toSqliteBindings(options?.bind);
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...bindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(Array.isArray(row) ? row : [row]);
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...bindings);
        lastChanges = Number(res.changes);
        totalChanges += lastChanges;
      }
    },
  };
}

export function createMemoryBlobStore(): EngineWasmBlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    deleteBlob(key) {
      map.delete(key);
    },
    readBlob(key) {
      return map.get(key) ?? null;
    },
    writeBlob(key, bytes) {
      map.set(key, bytes.slice());
    },
  };
}
