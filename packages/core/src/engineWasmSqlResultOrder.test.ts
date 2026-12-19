import { describe, expect, test } from "bun:test";
import { executeHostSqlFrame } from "./engineWasmCodec";
import { FrameWriter, SQL_STATUS } from "./engineWasmFrame";
import {
  decodeSqlResponseFrame,
  encodeSqlRequestFrame,
} from "./engineWasmFrame.testUtils";
import {
  type EngineWasmSqlResultSink,
  SqlResultFrameSink,
} from "./engineWasmSqlResult";

const SELECT = encodeSqlRequestFrame("SELECT 1");

describe("a result handed over out of order", () => {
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
