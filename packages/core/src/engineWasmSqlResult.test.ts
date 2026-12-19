import { describe, expect, test } from "bun:test";
import {
  type EngineWasmSqliteDatabase,
  executeHostSqlFrame,
} from "./engineWasmCodec";
import { FrameWriter, SQL_STATUS } from "./engineWasmFrame";
import {
  bytesToHex,
  decodeSqlResponseFrame,
  encodeSqlRequestFrame,
} from "./engineWasmFrame.testUtils";
import {
  type EngineWasmSqlResultSink,
  SqlResultFrameSink,
} from "./engineWasmSqlResult";

/** One cell as SQLite holds it: TEXT as its UTF-8 bytes. */
type StoredCell =
  | { readonly kind: "null" }
  | { readonly kind: "integer"; readonly value: bigint }
  | { readonly kind: "real"; readonly value: number }
  | { readonly kind: "text"; readonly utf8: Uint8Array }
  | { readonly kind: "blob"; readonly bytes: Uint8Array };

const ENCODER = new TextEncoder();
// As `sqlite3.wasm` decodes text: invalid UTF-8 becomes U+FFFD.
const DECODER = new TextDecoder();

const text = (value: string): StoredCell => ({
  kind: "text",
  utf8: ENCODER.encode(value),
});
const integer = (value: bigint): StoredCell => ({ kind: "integer", value });

/** The value `oo1.DB.exec()` yields for a cell with `rowMode: "array"`. */
function oo1Value(cell: StoredCell): unknown {
  switch (cell.kind) {
    case "null":
      return null;
    case "integer":
      return cell.value >= BigInt(Number.MIN_SAFE_INTEGER) &&
        cell.value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(cell.value)
        : cell.value;
    case "real":
      return cell.value;
    case "text":
      return DECODER.decode(cell.utf8);
    case "blob":
      return cell.bytes.slice();
  }
}

/** Feeds `sink` as the worker's SQLite adapter does, from a copy of a heap. */
function streamInto(
  sink: EngineWasmSqlResultSink,
  columns: readonly string[],
  rows: readonly (readonly StoredCell[])[],
): void {
  const heap = new Uint8Array(4096);
  const place = (bytes: Uint8Array): number => {
    const offset = 64 + (bytes.byteLength % 7);
    heap.fill(0xee);
    heap.set(bytes, offset);
    return offset;
  };
  sink.start(columns.length);
  for (const name of columns) {
    const utf8 = ENCODER.encode(name);
    if (!sink.asciiText(heap, place(utf8), utf8.byteLength)) {
      sink.text(name);
    }
  }
  for (const row of rows) {
    for (const cell of row) {
      if (cell.kind === "null") {
        sink.null();
      } else if (cell.kind === "integer") {
        sink.integer(cell.value);
      } else if (cell.kind === "real") {
        sink.real(cell.value);
      } else if (cell.kind === "blob") {
        sink.blob(heap, place(cell.bytes), cell.bytes.byteLength);
      } else if (
        !sink.asciiText(heap, place(cell.utf8), cell.utf8.byteLength)
      ) {
        sink.text(DECODER.decode(cell.utf8));
      }
    }
    sink.endRow();
  }
}

function collectingDatabase(
  columns: readonly string[],
  rows: readonly (readonly StoredCell[])[],
  changes: number,
): EngineWasmSqliteDatabase {
  let total = 100;
  return {
    changes: () => total,
    exec(_sql, options) {
      options?.columnNames?.push(...columns);
      options?.resultRows?.push(...rows.map((row) => row.map(oo1Value)));
      total += changes;
    },
  };
}

function streamingDatabase(
  columns: readonly string[],
  rows: readonly (readonly StoredCell[])[],
  changes: number,
): EngineWasmSqliteDatabase {
  let total = 100;
  return {
    changes: () => total,
    exec() {
      throw new Error("a streamed statement must not also be collected");
    },
    execInto(_sql, _bind, sink) {
      streamInto(sink, columns, rows);
      total += changes;
      return true;
    },
  };
}

const SELECT = encodeSqlRequestFrame("SELECT 1");

function bothFrames(
  columns: readonly string[],
  rows: readonly (readonly StoredCell[])[],
  changes = 0,
): { collected: string; streamed: string } {
  return {
    collected: bytesToHex(
      executeHostSqlFrame(collectingDatabase(columns, rows, changes), SELECT),
    ),
    streamed: bytesToHex(
      executeHostSqlFrame(streamingDatabase(columns, rows, changes), SELECT),
    ),
  };
}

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

const TEXTS = [
  "",
  "a",
  "doc-bench-007",
  "2026-12-18T22:18:17.792Z",
  "with\u0000nul",
  "caf\u00e9",
  "\u65e5\u672c\u8a9e",
  "\ud83d\ude00 emoji",
  "x".repeat(256),
  "x".repeat(257),
  `${"y".repeat(255)}\u00e9`,
];

function randomCell(next: (bound: number) => number): StoredCell {
  switch (next(7)) {
    case 0:
      return { kind: "null" };
    case 1:
      return integer(
        [0n, -1n, 42n, 2n ** 53n, -(2n ** 63n), 2n ** 63n - 1n][next(6)] ?? 0n,
      );
    case 2:
      return { kind: "real", value: [1.5, -0.25, 3, 1e300, 0][next(5)] ?? 0 };
    case 3: {
      const bytes = new Uint8Array(next(40));
      for (let i = 0; i < bytes.byteLength; i += 1) {
        bytes[i] = next(256);
      }
      return { bytes, kind: "blob" };
    }
    case 4: {
      // Bytes that are not UTF-8: decoded with U+FFFD, never copied.
      const utf8 = new Uint8Array(1 + next(6));
      for (let i = 0; i < utf8.byteLength; i += 1) {
        utf8[i] = 0x80 + next(128);
      }
      return { kind: "text", utf8 };
    }
    default:
      return text(TEXTS[next(TEXTS.length)] ?? "");
  }
}

describe("a result streamed into its frame", () => {
  test("is byte for byte the frame of the same rows collected", () => {
    const next = createRng(0x5eed);
    for (let round = 0; round < 300; round += 1) {
      const width = next(6);
      const columns = Array.from({ length: width }, (_, index) =>
        index % 3 === 2 ? `col\u00e9${index}` : `column_${index}`,
      );
      const rows = Array.from({ length: width === 0 ? 0 : next(8) }, () =>
        Array.from({ length: width }, () => randomCell(next)),
      );
      const { collected, streamed } = bothFrames(columns, rows, next(3));
      expect(streamed).toBe(collected);
    }
  });

  test("copies short ASCII text and decodes every other text", () => {
    const columns = ["a"];
    for (const value of TEXTS) {
      const calls: string[] = [];
      const database: EngineWasmSqliteDatabase = {
        changes: () => 0,
        exec() {
          throw new Error("not collected");
        },
        execInto(_sql, _bind, sink) {
          const recording: EngineWasmSqlResultSink = {
            asciiText(memory, offset, length) {
              const copied = sink.asciiText(memory, offset, length);
              calls.push(copied ? "copied" : "declined");
              return copied;
            },
            blob: (memory, offset, length) => sink.blob(memory, offset, length),
            endRow: () => sink.endRow(),
            integer: (cell) => sink.integer(cell),
            null: () => sink.null(),
            real: (cell) => sink.real(cell),
            start: (count) => sink.start(count),
            text(cell) {
              calls.push("decoded");
              sink.text(cell);
            },
          };
          streamInto(recording, columns, [[text(value)]]);
          return true;
        },
      };
      const response = decodeSqlResponseFrame(
        executeHostSqlFrame(database, SELECT),
      );
      expect(response).toEqual({
        columns,
        ok: true,
        rows: [[{ t: "s", v: value }]],
        rowsAffected: 0n,
      });
      const ascii = ENCODER.encode(value).every((byte) => byte < 0x80);
      const copied = ascii && value.length <= 256;
      expect([value, calls.slice(1)]).toEqual([
        value,
        copied ? ["copied"] : ["declined", "decoded"],
      ]);
    }
  });

  test("text that is declined leaves nothing behind in the frame", () => {
    const secret = ENCODER.encode("s\u00e9cret row data");
    const frame = FrameWriter.build(64, (writer) => {
      writer.u8(7);
      expect(writer.asciiText(true, secret, 0, secret.byteLength)).toBe(false);
      expect(writer.asciiText(false, secret, 0, secret.byteLength)).toBe(false);
      // Outside the memory it was handed, or no range at all: refused, not
      // read as zeroes, and nothing is taken back from the frame.
      expect(writer.asciiText(true, secret, 4, secret.byteLength)).toBe(false);
      for (const [offset, length] of [
        [-1, 2],
        [0, -1],
        [0, Number.NaN],
        [Number.NaN, 1],
        [0.5, 1],
        [0, 1.5],
      ] as const) {
        expect(writer.asciiText(true, secret, offset, length)).toBe(false);
        expect(writer.asciiText(false, secret, offset, length)).toBe(false);
      }
    });
    expect(frame.byteLength).toBe(2);
    const whole = new Uint8Array(frame.buffer);
    expect(whole.subarray(2).every((byte) => byte === 0)).toBe(true);
  });

  test("a statement the adapter declines is collected instead", () => {
    const rows = [[integer(7n), text("kept")]];
    const collecting = collectingDatabase(["n", "s"], rows, 1);
    let asked = 0;
    const database: EngineWasmSqliteDatabase = {
      changes: (total) => collecting.changes(total),
      exec: (sql, options) => collecting.exec(sql, options),
      execInto() {
        asked += 1;
        return false;
      },
    };
    expect(bytesToHex(executeHostSqlFrame(database, SELECT))).toBe(
      bothFrames(["n", "s"], rows, 1).collected,
    );
    expect(asked).toBe(1);
  });

  test("a result that is not a whole result is an error, never a frame", () => {
    const misuse: [string, (sink: EngineWasmSqlResultSink) => boolean][] = [
      [
        "declined a statement it had begun",
        (sink) => {
          sink.start(0);
          return false;
        },
      ],
      [
        "started twice",
        (sink) => {
          sink.start(0);
          sink.start(0);
          return true;
        },
      ],
      [
        "is incomplete",
        (sink) => {
          sink.start(2);
          sink.text("only one name");
          return true;
        },
      ],
      ["is incomplete", () => true],
      [
        "is incomplete",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.null();
          return true;
        },
      ],
      [
        "row width 1 disagrees with 2 columns",
        (sink) => {
          sink.start(2);
          sink.text("a");
          sink.text("b");
          sink.null();
          sink.endRow();
          return true;
        },
      ],
      [
        "cell while the result is names",
        (sink) => {
          sink.start(1);
          sink.null();
          return true;
        },
      ],
      [
        "cell while the result is idle",
        (sink) => {
          sink.asciiText(new Uint8Array(4), 0, 1);
          return true;
        },
      ],
      [
        "cell while the result is idle",
        (sink) => {
          sink.text("before start");
          return true;
        },
      ],
      [
        "row while the result is idle",
        (sink) => {
          sink.endRow();
          return true;
        },
      ],
      [
        "rows have no columns",
        (sink) => {
          sink.start(0);
          sink.endRow();
          return true;
        },
      ],
      [
        "row is wider than its 1 columns",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.null();
          sink.asciiText(new Uint8Array(4), 0, 1);
          return true;
        },
      ],
      [
        "outside the SQLite heap",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.blob(new Uint8Array(4), 0, -1);
          return true;
        },
      ],
      [
        "outside the SQLite heap",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.blob(new Uint8Array(4), Number.NaN, 1);
          return true;
        },
      ],
      [
        "outside the SQLite heap",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.blob(new Uint8Array(4), 2, 3);
          return true;
        },
      ],
      [
        "Non-finite SQLite number",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.real(Number.POSITIVE_INFINITY);
          return true;
        },
      ],
      [
        "disk I/O error",
        (sink) => {
          sink.start(1);
          sink.text("a");
          sink.text("a row read before the failure");
          sink.endRow();
          throw new Error("disk I/O error");
        },
      ],
    ];
    for (const [message, run] of misuse) {
      const response = decodeSqlResponseFrame(
        executeHostSqlFrame(
          {
            changes: () => 0,
            exec() {
              throw new Error("not collected");
            },
            execInto: (_sql, _bind, sink) => run(sink),
          },
          SELECT,
        ),
      );
      expect(response.ok).toBe(false);
      if (!response.ok) {
        expect(response.status).toBe(SQL_STATUS.io);
        expect(response.message).toContain(message);
      }
    }
  });
});

describe("a finished result", () => {
  test("takes nothing more", () => {
    FrameWriter.build(64, (writer) => {
      const sink = new SqlResultFrameSink(writer);
      sink.start(1);
      sink.text("a");
      sink.null();
      sink.endRow();
      sink.finish(0);
      expect(() => sink.null()).toThrow("cell while the result is finished");
      expect(() => sink.endRow()).toThrow("row while the result is finished");
      expect(() => sink.start(1)).toThrow("started twice");
      expect(() => sink.finish(0)).toThrow("is incomplete");
    });
  });
});
