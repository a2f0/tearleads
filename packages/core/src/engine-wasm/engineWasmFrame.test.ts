import { describe, expect, test } from "bun:test";
import {
  type EngineWasmSqliteDatabase,
  executeHostBlobFrame,
  executeHostSqlFrame,
  runWipedHostFrameOp,
} from "./engineWasmCodec";
import {
  FrameReader,
  FrameWriter,
  HOST_FRAME_VERSION,
  SQL_STATUS,
} from "./engineWasmFrame";
import {
  decodeBlobResponseFrame,
  decodeSqlResponseFrame,
  encodeBlobRequestFrame,
  encodeSqlRequestFrame,
  type FrameSqlValue,
} from "./engineWasmFrame.testUtils";

/** Deterministic xorshift generator: the same cases on every run. */
function createRng(seed: number): (bound: number) => number {
  let state = seed >>> 0;
  return (bound) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % bound;
  };
}

function trackingAllocator(): {
  allocate: (byteLength: number) => Uint8Array;
  buffers: Uint8Array[];
} {
  const buffers: Uint8Array[] = [];
  return {
    allocate: (byteLength) => {
      const buffer = new Uint8Array(byteLength);
      buffers.push(buffer);
      return buffer;
    },
    buffers,
  };
}

function rowsDatabase(
  columns: string[],
  rows: unknown[][],
): EngineWasmSqliteDatabase {
  return {
    changes: () => 0,
    exec(_sql, options) {
      options?.columnNames?.push(...columns);
      options?.resultRows?.push(...rows);
    },
  };
}

const SELECT = encodeSqlRequestFrame("SELECT 1");

describe("host frame writer and reader", () => {
  test("a frame that outgrows its buffer wipes the buffer it leaves", () => {
    const { allocate, buffers } = trackingAllocator();
    const frame = FrameWriter.build(
      16,
      (writer) => {
        writer.text("secret row data that does not fit in sixteen bytes");
        writer.bytes(new Uint8Array(300).fill(0xaa));
      },
      allocate,
    );
    expect(buffers.length).toBeGreaterThan(1);
    const live = buffers.at(-1);
    expect(frame.buffer).toBe(live?.buffer as ArrayBuffer);
    for (const retired of buffers.slice(0, -1)) {
      expect(retired.every((byte) => byte === 0)).toBe(true);
    }
    expect(frame[0]).toBe(HOST_FRAME_VERSION);
    const reader = new FrameReader(frame);
    expect(reader.text()).toBe(
      "secret row data that does not fit in sixteen bytes",
    );
    expect(reader.bytes().every((byte) => byte === 0xaa)).toBe(true);
    reader.finish();
  });

  test("a frame abandoned on an error is wiped", () => {
    const { allocate, buffers } = trackingAllocator();
    expect(() =>
      FrameWriter.build(
        16,
        (writer) => {
          writer.text("secret row data that does not fit in sixteen bytes");
          throw new Error("unsupported cell");
        },
        allocate,
      ),
    ).toThrow("unsupported cell");
    expect(buffers.length).toBeGreaterThan(1);
    for (const buffer of buffers) {
      expect(buffer.every((byte) => byte === 0)).toBe(true);
    }
  });

  test("integers outside i64 and lengths outside u32 are refused, not wrapped", () => {
    for (const value of [2n ** 63n, -(2n ** 63n) - 1n]) {
      expect(() => FrameWriter.build(16, (w) => w.i64(value))).toThrow(
        /does not fit in 64 bits/,
      );
    }
    for (const value of [-1n, 2n ** 64n]) {
      expect(() => FrameWriter.build(16, (w) => w.u64(value))).toThrow(
        /does not fit in 64 bits/,
      );
    }
    for (const value of [-1, 2 ** 32, 1.5, Number.NaN]) {
      expect(() => FrameWriter.build(16, (w) => w.u32(value))).toThrow(
        /exceeds u32/,
      );
    }
    const extremes = FrameWriter.build(16, (w) => {
      w.i64(-(2n ** 63n));
      w.i64(2n ** 63n - 1n);
    });
    const reader = new FrameReader(extremes);
    expect([reader.i64(), reader.i64()]).toEqual([
      -(2n ** 63n),
      2n ** 63n - 1n,
    ]);
  });

  test("reads past the end, trailing bytes, and other versions are refused", () => {
    const frame = FrameWriter.build(16, (w) => w.u32(7));
    expect(() => new FrameReader(frame).i64()).toThrow("frame is truncated");
    expect(() => new FrameReader(frame).finish()).toThrow(
      "frame has trailing bytes",
    );
    expect(() => new FrameReader(new Uint8Array(0))).toThrow(
      "frame is truncated",
    );
    for (const version of [0, 1, 3, 255]) {
      expect(() => new FrameReader(Uint8Array.of(version, 0))).toThrow(
        "unsupported frame version",
      );
    }
    // A reader over a view must not see the bytes around it.
    const padded = new Uint8Array(frame.byteLength + 16).fill(0xff);
    padded.set(frame, 8);
    const inner = new FrameReader(padded.subarray(8, 8 + frame.byteLength));
    expect(inner.u32()).toBe(7);
    expect(() => inner.u8()).toThrow("frame is truncated");
  });
});

describe("host frame ops", () => {
  test("the request and the response are wiped on every path", () => {
    const run = (
      execute: (request: Uint8Array) => Uint8Array,
      deliver: (response: Uint8Array) => number,
    ) => {
      const request = Uint8Array.of(1, 2, 3);
      let outcome: unknown;
      try {
        outcome = runWipedHostFrameOp(request, execute, deliver);
      } catch (error: unknown) {
        outcome = error;
      }
      return { outcome, request };
    };
    const response = Uint8Array.of(9, 9, 9, 9);
    let delivered: number[] = [];
    const ok = run(
      () => response,
      (resp) => {
        delivered = [...resp];
        return 42;
      },
    );
    expect(ok.outcome).toBe(42);
    expect(delivered).toEqual([9, 9, 9, 9]);
    expect([...ok.request, ...response]).toEqual([0, 0, 0, 0, 0, 0, 0]);

    const undelivered = Uint8Array.of(7, 7);
    const failedDelivery = run(
      () => undelivered,
      () => {
        throw new Error("alloc failed");
      },
    );
    expect(failedDelivery.outcome).toEqual(new Error("alloc failed"));
    expect([...failedDelivery.request, ...undelivered]).toEqual([
      0, 0, 0, 0, 0,
    ]);

    const failedExecute = run(
      () => {
        throw new Error("exec failed");
      },
      () => 0,
    );
    expect(failedExecute.outcome).toEqual(new Error("exec failed"));
    expect([...failedExecute.request]).toEqual([0, 0, 0]);
  });

  test("blob bindings alias the request frame, so wiping it wipes them", () => {
    const kept: Uint8Array[] = [];
    const db: EngineWasmSqliteDatabase = {
      changes: () => 0,
      exec(_sql, options) {
        for (const value of options?.bind ?? []) {
          if (value instanceof Uint8Array) kept.push(value);
        }
      },
    };
    const request = encodeSqlRequestFrame("INSERT INTO t VALUES (?1)", [
      { t: "b", v: Uint8Array.of(0xde, 0xad, 0xbe, 0xef) },
    ]);
    let seenDuringExec: number[] = [];
    runWipedHostFrameOp(
      request,
      (req) => {
        const response = executeHostSqlFrame(db, req);
        seenDuringExec = [...(kept[0] ?? [])];
        return response;
      },
      () => 0,
    );
    expect(seenDuringExec).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect([...(kept[0] ?? [1])]).toEqual([0, 0, 0, 0]);
  });

  test("a blob written through the host is the store's own copy", () => {
    const stored = new Map<string, Uint8Array>();
    const request = encodeBlobRequestFrame(
      "write",
      "k",
      Uint8Array.of(1, 2, 3),
    );
    runWipedHostFrameOp(
      request,
      (req) =>
        executeHostBlobFrame(
          {
            deleteBlob: () => undefined,
            readBlob: () => null,
            writeBlob: (key, bytes) => {
              stored.set(key, bytes);
            },
          },
          req,
        ),
      () => 0,
    );
    expect([...(stored.get("k") ?? [])]).toEqual([1, 2, 3]);
  });

  test("unsupported and unsafe cells become an I/O error frame", () => {
    const cases: [unknown, RegExp][] = [
      [Number.NaN, /Non-finite SQLite number/],
      [Number.POSITIVE_INFINITY, /Non-finite SQLite number/],
      [2 ** 53, /Unsafe integer number/],
      [2n ** 63n, /does not fit in 64 bits/],
      [{ nested: true }, /Unsupported SQLite result cell type/],
      [true, /Unsupported SQLite result cell type/],
    ];
    for (const [cell, message] of cases) {
      const response = decodeSqlResponseFrame(
        executeHostSqlFrame(rowsDatabase(["a"], [["secret"], [cell]]), SELECT),
      );
      expect(response.ok ? "" : response.message).toMatch(message);
      expect(response.ok ? -1 : response.status).toBe(SQL_STATUS.io);
    }
    const columnless = decodeSqlResponseFrame(
      executeHostSqlFrame(rowsDatabase([], [[]]), SELECT),
    );
    expect(columnless.ok ? "" : columnless.message).toBe(
      "host SQL rows have no columns",
    );
    const ragged = decodeSqlResponseFrame(
      executeHostSqlFrame(rowsDatabase(["a", "b"], [[1]]), SELECT),
    );
    expect(ragged.ok ? "" : ragged.message).toBe(
      "host SQL row width 1 disagrees with 2 columns",
    );
  });

  test("a binding count larger than the frame is refused before any binding is read", () => {
    const frame = encodeSqlRequestFrame("SELECT 1").slice();
    new DataView(frame.buffer).setUint32(frame.length - 4, 0xffff_ffff, true);
    const response = decodeSqlResponseFrame(
      executeHostSqlFrame(rowsDatabase([], []), frame),
    );
    expect(response.ok ? "" : response.message).toBe(
      "malformed host SQL request frame: frame binding count exceeds frame size",
    );
  });

  test("a frame built in part of a larger buffer stays inside its part", () => {
    const arena = new Uint8Array(64).fill(0xee);
    const frame = FrameWriter.build(
      16,
      (writer) => writer.u32(7),
      () => arena.subarray(8, 24),
    );
    expect([...frame]).toEqual([HOST_FRAME_VERSION, 7, 0, 0, 0]);
    expect(() =>
      FrameWriter.build(
        16,
        (writer) => {
          writer.f64(1.5);
          writer.f64(2.5);
        },
        () => arena.subarray(8, 24),
      ),
    ).toThrow();
    expect(arena.subarray(24).every((byte) => byte === 0xee)).toBe(true);
    expect(arena.subarray(0, 8).every((byte) => byte === 0xee)).toBe(true);
  });

  test("locked databases report busy and typed-array cells cross as blobs", () => {
    for (const message of [
      "SQLITE_BUSY: database is locked",
      "sqlite_locked",
      "Database Is Locked",
    ]) {
      const response = decodeSqlResponseFrame(
        executeHostSqlFrame(
          {
            changes: () => 0,
            exec() {
              throw new Error(message);
            },
          },
          SELECT,
        ),
      );
      expect(response).toEqual({ message, ok: false, status: SQL_STATUS.busy });
    }
    const response = decodeSqlResponseFrame(
      executeHostSqlFrame(
        rowsDatabase(
          ["a", "b", "c"],
          [[undefined, new Uint16Array([0x0201]), -0]],
        ),
        SELECT,
      ),
    );
    expect(response).toEqual({
      columns: ["a", "b", "c"],
      ok: true,
      rows: [[null, { t: "b", v: Uint8Array.of(1, 2) }, { t: "i", v: 0n }]],
      rowsAffected: 0n,
    });
  });

  test("random results round-trip and mutated request frames never throw", () => {
    const next = createRng(0x5eed0004);
    const alphabet = ["a", "Z", " ", "\u0000", "é", "日", "🚀"];
    const text = (max: number) =>
      Array.from({ length: next(max + 1) }, () => alphabet[next(7)]).join("");
    const value = (): FrameSqlValue => {
      const kind = next(5);
      if (kind === 0) return null;
      if (kind === 1) {
        return {
          t: "i",
          v: BigInt.asIntN(
            64,
            (BigInt(next(2 ** 31)) << 33n) | BigInt(next(2 ** 31)),
          ),
        };
      }
      if (kind === 2) return { t: "r", v: next(1000) / 8 + 0.0625 };
      if (kind === 3) return { t: "s", v: text(12) };
      return {
        t: "b",
        v: Uint8Array.from({ length: next(20) }, () => next(256)),
      };
    };
    for (let i = 0; i < 300; i += 1) {
      const width = next(5);
      const columns = Array.from({ length: width }, (_, c) => `c${c}`);
      const rows = Array.from({ length: width === 0 ? 0 : next(6) }, () =>
        columns.map(value),
      );
      const response = decodeSqlResponseFrame(
        executeHostSqlFrame(
          rowsDatabase(
            columns,
            rows.map((row) =>
              row.map((cell) => (cell === null ? null : cell.v)),
            ),
          ),
          SELECT,
        ),
      );
      expect(response).toEqual({ columns, ok: true, rows, rowsAffected: 0n });
    }
    const seeds = [
      encodeSqlRequestFrame("SELECT ?1, ?2, ?3", [
        { t: "i", v: 7n },
        { t: "s", v: "abc" },
        { t: "b", v: Uint8Array.of(1, 2, 3) },
      ]),
      encodeBlobRequestFrame("write", "key", Uint8Array.of(9, 8, 7)),
    ];
    const db = rowsDatabase([], []);
    const store = {
      deleteBlob: () => undefined,
      readBlob: () => null,
      writeBlob: () => undefined,
    };
    for (let i = 0; i < 20_000; i += 1) {
      let frame = (seeds[next(2)] ?? SELECT).slice();
      for (let m = next(3); m >= 0; m -= 1) {
        const kind = next(4);
        if (kind === 0 && frame.length > 0) {
          const at = next(frame.length);
          frame[at] = (frame[at] ?? 0) ^ (1 << next(8));
        } else if (kind === 1 && frame.length > 0) {
          frame[next(frame.length)] = 0xff;
        } else if (kind === 2) {
          frame = frame.slice(0, next(frame.length + 1));
        } else {
          const longer = new Uint8Array(frame.length + next(6));
          longer.set(frame);
          frame = longer;
        }
      }
      // Decoding the response proves each one is itself a well-formed frame.
      decodeSqlResponseFrame(executeHostSqlFrame(db, frame.slice()));
      decodeBlobResponseFrame(executeHostBlobFrame(store, frame.slice()));
    }
  });
});
