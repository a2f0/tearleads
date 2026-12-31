import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type EngineWasmBindScalar,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
  executeHostBlobFrame,
  executeHostSqlFrame,
} from "./engineWasmCodec";
import { SQL_STATUS } from "./engineWasmFrame";
import {
  bytesToHex,
  decodeBlobResponseFrame,
  decodeSqlResponseFrame,
  encodeBlobRequestFrame,
  encodeSqlRequestFrame,
  type FrameBlobResponse,
  type FrameSqlValue,
  hexToBytes,
} from "./engineWasmFrame.testUtils";

/**
 * Golden vectors shared with
 * `crates/tearleads-engine-wasm/src/tests_sql_codec_vectors.rs`: the host
 * codec here and the Rust engine codec must agree byte for byte.
 */
type VectorValue =
  | null
  | { readonly i: string }
  | { readonly r: string }
  | { readonly s: string }
  | { readonly b: string };

interface Vector {
  readonly expect: "valid" | "invalid";
  readonly name: string;
  readonly kind: "sqlRequest" | "sqlResponse" | "blobRequest" | "blobResponse";
  readonly hex: string;
  readonly sql?: string;
  readonly bindings?: VectorValue[];
  readonly result?: {
    readonly rowsAffected: string;
    readonly columns: string[];
    readonly rows: VectorValue[][];
  };
  readonly hostNormalizes?: boolean;
  readonly error?: { readonly status: string; readonly message: string };
  readonly op?: "read" | "write" | "delete";
  readonly key?: string;
  readonly data?: string;
  readonly reply?: "ok" | "data" | "notFound" | "error" | "storageFull";
  readonly message?: string;
}

const [meta, ...lines]: [{ readonly version: number }, ...Vector[]] =
  readFileSync(
    fileURLToPath(
      new URL(
        "../../crates/tearleads-engine-wasm/testdata/host_frame_vectors.jsonl",
        import.meta.url,
      ),
    ),
    "utf8",
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line)) as [{ version: number }, ...Vector[]];
const vectors = {
  invalid: lines.filter((vector) => vector.expect === "invalid"),
  valid: lines.filter((vector) => vector.expect === "valid"),
  version: meta.version,
};

function realFromBits(hex: string): number {
  return new DataView(hexToBytes(hex).buffer).getFloat64(0, false);
}

function frameValue(value: VectorValue): FrameSqlValue {
  if (value === null) return null;
  if ("i" in value) return { t: "i", v: BigInt(value.i) };
  if ("r" in value) return { t: "r", v: realFromBits(value.r) };
  if ("s" in value) return { t: "s", v: value.s };
  return { t: "b", v: hexToBytes(value.b) };
}

/** What the host hands SQLite for a binding, and what SQLite hands it back. */
function hostScalar(value: VectorValue): EngineWasmBindScalar {
  if (value === null) return null;
  if ("i" in value) {
    const int = BigInt(value.i);
    return int >= BigInt(Number.MIN_SAFE_INTEGER) &&
      int <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(int)
      : int;
  }
  if ("r" in value) return realFromBits(value.r);
  if ("s" in value) return value.s;
  return hexToBytes(value.b);
}

function fakeDatabase(
  run: (
    sql: string,
    bind: ReadonlyArray<EngineWasmBindScalar>,
  ) => {
    columns: string[];
    rows: unknown[][];
    rowsAffected: number;
  },
): EngineWasmSqliteDatabase {
  let total = 0;
  return {
    changes: () => total,
    exec(sql, options) {
      const out = run(sql, options?.bind ?? []);
      options?.columnNames?.push(...out.columns);
      options?.resultRows?.push(...out.rows);
      total += out.rowsAffected;
    },
  };
}

const STATUS_BY_NAME: Record<string, number> = SQL_STATUS;

function checkSqlRequest(vector: Vector, frame: Uint8Array): void {
  const bindings = vector.bindings ?? [];
  expect(
    bytesToHex(
      encodeSqlRequestFrame(vector.sql ?? "", bindings.map(frameValue)),
    ),
  ).toBe(vector.hex);
  const seen: { sql: string; bind: EngineWasmBindScalar[] }[] = [];
  const response = executeHostSqlFrame(
    fakeDatabase((sql, bind) => {
      seen.push({
        bind: bind.map((b) => (b instanceof Uint8Array ? b.slice() : b)),
        sql,
      });
      return { columns: [], rows: [], rowsAffected: 0 };
    }),
    frame,
  );
  expect(decodeSqlResponseFrame(response).ok).toBe(true);
  expect(seen).toEqual([
    { bind: bindings.map(hostScalar), sql: vector.sql ?? "" },
  ]);
  // -0 and 0 compare equal above; the sign must survive too.
  seen[0]?.bind.forEach((value, i) => {
    expect(Object.is(value, hostScalar(bindings[i] ?? null))).toBe(
      !(value instanceof Uint8Array),
    );
  });
}

function checkSqlResponse(vector: Vector, frame: Uint8Array): void {
  const decoded = decodeSqlResponseFrame(frame);
  const request = encodeSqlRequestFrame("SELECT 1");
  if (vector.error) {
    const { message, status } = vector.error;
    expect(decoded).toEqual({
      message,
      ok: false,
      status: STATUS_BY_NAME[status] ?? -1,
    });
    if (status === "busy" || status === "io" || status === "storageFull") {
      const produced = executeHostSqlFrame(
        fakeDatabase(() => {
          throw new Error(message);
        }),
        request,
      );
      // An empty Error message is reported as the stringified error.
      expect(bytesToHex(produced) === vector.hex).toBe(message.length > 0);
    }
    return;
  }
  const result = vector.result ?? { columns: [], rows: [], rowsAffected: "0" };
  expect(decoded).toEqual({
    columns: result.columns,
    ok: true,
    rows: result.rows.map((row) => row.map(frameValue)),
    rowsAffected: BigInt(result.rowsAffected),
  });
  if (vector.hostNormalizes !== true) {
    const produced = executeHostSqlFrame(
      fakeDatabase(() => ({
        columns: result.columns,
        rows: result.rows.map((row) =>
          row.map((cell) =>
            cell !== null && "i" in cell ? BigInt(cell.i) : hostScalar(cell),
          ),
        ),
        rowsAffected: Number(result.rowsAffected),
      })),
      request,
    );
    expect(bytesToHex(produced)).toBe(vector.hex);
  }
}

function recordingBlobStore(
  stored: Uint8Array | null,
  failure?: string,
): { store: EngineWasmBlobStore; calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    store: {
      deleteBlob: (key) => {
        calls.push(["delete", key]);
      },
      readBlob: (key) => {
        calls.push(["read", key]);
        if (failure !== undefined) throw new Error(failure);
        return stored;
      },
      writeBlob: (key, bytes) => {
        calls.push(["write", key, bytesToHex(bytes)]);
      },
    },
  };
}

function checkBlobRequest(vector: Vector, frame: Uint8Array): void {
  const op = vector.op ?? "read";
  const key = vector.key ?? "";
  const data = vector.data === undefined ? undefined : hexToBytes(vector.data);
  expect(bytesToHex(encodeBlobRequestFrame(op, key, data))).toBe(vector.hex);
  const { calls, store } = recordingBlobStore(null);
  const reply = decodeBlobResponseFrame(executeHostBlobFrame(store, frame));
  expect(reply.reply).toBe(op === "read" ? "notFound" : "ok");
  expect(calls).toEqual([
    op === "write" ? [op, key, vector.data ?? ""] : [op, key],
  ]);
}

function checkBlobResponse(vector: Vector, frame: Uint8Array): void {
  const reply = vector.reply ?? "ok";
  const data = vector.data === undefined ? undefined : hexToBytes(vector.data);
  const expected: FrameBlobResponse =
    reply === "data"
      ? { data: data ?? new Uint8Array(0), reply }
      : reply === "error" || reply === "storageFull"
        ? { message: vector.message ?? "", reply }
        : { reply };
  expect(decodeBlobResponseFrame(frame)).toEqual(expected);
  const { store } = recordingBlobStore(data ?? null, vector.message);
  const produced = executeHostBlobFrame(
    store,
    encodeBlobRequestFrame(reply === "ok" ? "delete" : "read", "key"),
  );
  expect(bytesToHex(produced)).toBe(vector.hex);
}

/** The host refuses the frame without reaching SQLite or the blob store. */
function expectRejected(kind: Vector["kind"], name: string, frame: Uint8Array) {
  if (kind === "sqlRequest") {
    let executed = 0;
    const response = decodeSqlResponseFrame(
      executeHostSqlFrame(
        fakeDatabase(() => {
          executed += 1;
          return { columns: [], rows: [], rowsAffected: 0 };
        }),
        frame,
      ),
    );
    expect([name, executed, response.ok]).toEqual([name, 0, false]);
    expect(response.ok ? "" : response.message).toStartWith(
      "malformed host SQL request frame: ",
    );
    expect(response.ok ? -1 : response.status).toBe(SQL_STATUS.io);
  } else if (kind === "blobRequest") {
    const { calls, store } = recordingBlobStore(null);
    const response = decodeBlobResponseFrame(
      executeHostBlobFrame(store, frame),
    );
    expect([name, calls, response.reply]).toEqual([name, [], "error"]);
    expect(response.reply === "error" ? response.message : "").toStartWith(
      "malformed host blob request frame: ",
    );
  } else if (kind === "sqlResponse") {
    expect(() => decodeSqlResponseFrame(frame)).toThrow();
  } else {
    expect(() => decodeBlobResponseFrame(frame)).toThrow();
  }
}

describe("host frame golden vectors", () => {
  test("encode and decode identically on both sides", () => {
    expect(vectors.version).toBe(2);
    expect(vectors.valid.length).toBeGreaterThanOrEqual(30);
    for (const vector of vectors.valid) {
      const frame = hexToBytes(vector.hex);
      if (vector.kind === "sqlRequest") checkSqlRequest(vector, frame);
      else if (vector.kind === "sqlResponse") checkSqlResponse(vector, frame);
      else if (vector.kind === "blobRequest") checkBlobRequest(vector, frame);
      else checkBlobResponse(vector, frame);
    }
  });

  test("invalid frames are rejected as malformed without reaching SQLite or the blob store", () => {
    expect(vectors.invalid.length).toBeGreaterThanOrEqual(50);
    for (const vector of vectors.invalid) {
      expectRejected(vector.kind, vector.name, hexToBytes(vector.hex));
    }
  });

  // The rule in the vector file: every strict prefix of a valid frame, the
  // frame with a trailing byte, and the frame under another version are
  // invalid unless the result is itself a valid vector of the same kind.
  test("frames derived from valid vectors are rejected as malformed", () => {
    const known = new Set(vectors.valid.map((v) => `${v.kind}:${v.hex}`));
    let checked = 0;
    for (const vector of vectors.valid) {
      const frame = hexToBytes(vector.hex);
      const derived = Array.from({ length: frame.length }, (_, length) =>
        frame.slice(0, length),
      );
      derived.push(Uint8Array.of(...frame, 0));
      for (const version of [0, 1, 3, 255]) {
        derived.push(Uint8Array.of(version, ...frame.subarray(1)));
      }
      for (const candidate of derived) {
        const hex = bytesToHex(candidate);
        if (!known.has(`${vector.kind}:${hex}`)) {
          expectRejected(
            vector.kind,
            `${vector.kind} derived ${hex}`,
            candidate,
          );
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(1000);
  });
});
