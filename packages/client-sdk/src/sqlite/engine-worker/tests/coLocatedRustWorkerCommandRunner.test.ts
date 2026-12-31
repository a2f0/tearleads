import { describe, expect, test } from "bun:test";
import { TearleadsCoreError } from "@tearleads/core";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  decodeRpcMethod,
  pbBytes,
  pbVarintField,
  rpcErr,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import {
  type CoLocatedRustWorkerRequestBody,
  CoLocatedRustWorkerRequestTimeout,
  createCoLocatedRustWorkerCommandRunner,
  wipeRawProtoResponse,
} from "../coLocatedRustWorkerCommandRunner";
import type { CoLocatedRustWorkerResultPayload } from "../coLocatedRustWorkerProtocol";

interface SentFrame {
  readonly method: string;
  readonly rpc: string | null;
  readonly signsOut: boolean;
}

/** A runner over a worker that answers each frame with `answer`. */
function runnerAnswering(
  answer: (
    request: CoLocatedRustWorkerRequestBody,
  ) => CoLocatedRustWorkerResultPayload | Promise<never>,
) {
  const sent: SentFrame[] = [];
  const answers: Uint8Array[] = [];
  const runner = createCoLocatedRustWorkerCommandRunner({
    runtimePeerSeed: "runner-test-seed",
    async send(request) {
      sent.push({
        method: request.method,
        rpc:
          request.method === "rawProto" ? decodeRpcMethod(request.bytes) : null,
        signsOut: request.method === "rawProto" && request.signsOut === true,
      });
      const payload = await answer(request);
      if (payload.kind === "rawProto") {
        answers.push(payload.bytes);
      }
      return payload;
    },
  });
  return { answers, runner, sent };
}

const EMPTY_MESSAGE = (): CoLocatedRustWorkerResultPayload => ({
  bytes: rpcOk([]),
  kind: "rawProto",
});

/** A response whose field 1 is a `SyncStatus` with its required enums set. */
const BARE_STATUS = (): CoLocatedRustWorkerResultPayload => ({
  bytes: rpcOk(
    pbBytes(1, [
      ...pbVarintField(1, 1),
      ...pbVarintField(4, 1),
      ...pbVarintField(21, 1),
    ]),
  ),
  kind: "rawProto",
});

describe("createCoLocatedRustWorkerCommandRunner", () => {
  test("encodes a command into one frame and zeroes the answer it decoded", async () => {
    const { answers, runner, sent } = runnerAnswering(EMPTY_MESSAGE);
    const result = await runner.run({
      containerId: "ctr-1",
      method: "listDocuments",
    });
    expect(result).toEqual({ documents: [], kind: "documents" });
    expect(sent).toEqual([
      {
        method: "rawProto",
        rpc: "tearleads.engine.v1.EngineDocumentService/ListDocuments",
        signsOut: false,
      },
    ]);
    expect(answers).toHaveLength(1);
    expect(answers[0]?.every((byte) => byte === 0)).toBe(true);
  });

  test("reports an engine error as its code and message, like the worker did", async () => {
    const { runner } = runnerAnswering(() => ({
      bytes: rpcErr(2, "containerId must not be empty"),
      kind: "rawProto",
    }));
    const failure = await runner
      .run({ containerId: "", method: "listDocuments" })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TearleadsCoreError);
    expect((failure as Error).message).toBe(
      "[INVALID_ARGUMENT] containerId must not be empty",
    );
  });

  test("names the command, not the frame, when the worker does not answer", async () => {
    const { runner } = runnerAnswering((request) =>
      Promise.reject(new CoLocatedRustWorkerRequestTimeout(request.method, 30)),
    );
    await expect(
      runner.run({ localId: "doc-1", method: "readDocument" }),
    ).rejects.toThrow(
      'Co-located Rust engine command "readDocument" timed out after 30ms.',
    );
    await expect(runner.run({ method: "syncStatus" })).rejects.toThrow(
      'Co-located Rust engine command "syncStatus" timed out after 30ms.',
    );
  });

  test("leaves sync control to the worker", async () => {
    const { runner, sent } = runnerAnswering((request) =>
      request.method === "syncSetOnline"
        ? {
            kind: "syncStatus",
            status: {
              marker: "from-worker",
            } as unknown as EngineWasmSyncStatus,
          }
        : EMPTY_MESSAGE(),
    );
    const result = await runner.run({ method: "syncSetOnline", online: false });
    expect(result).toMatchObject({
      kind: "syncStatus",
      status: { marker: "from-worker" },
    });
    expect(sent).toEqual([
      { method: "syncSetOnline", rpc: null, signsOut: false },
    ]);
    const confused = runnerAnswering(EMPTY_MESSAGE);
    await expect(
      confused.runner.run({ method: "syncSetOnline", online: true }),
    ).rejects.toThrow(/answered sync control with no status/);
  });

  test("marks only the frame that signs out", async () => {
    const { runner, sent } = runnerAnswering(BARE_STATUS);
    await runner.run({
      input: { operation: "logout" },
      method: "remoteAuthWorkflow",
    });
    await runner.run({
      input: { operation: "listSessions" },
      method: "remoteAuthWorkflow",
    });
    expect(sent.map(({ signsOut }) => signsOut)).toEqual([true, false]);
  });

  test("asks the worker to step sync after a write without waiting for it", async () => {
    let failKick = false;
    const { runner, sent } = runnerAnswering((request) => {
      if (request.method === "syncKick") {
        return failKick
          ? Promise.reject(new Error("worker stopped"))
          : { kind: "syncKicked" };
      }
      return EMPTY_MESSAGE();
    });
    const save = () =>
      runner.run({
        method: "saveDocument",
        params: { documentKind: "note", localId: "doc-1", text: "Kick" },
      });
    await save();
    expect(sent.map(({ method }) => method)).toEqual(["rawProto", "syncKick"]);

    // A kick the worker cannot run does not fail the write that asked for it.
    failKick = true;
    await expect(save()).resolves.toMatchObject({ kind: "documentSaved" });

    // A read asks for no kick.
    sent.length = 0;
    await runner.run({ containerId: "ctr-1", method: "listDocuments" });
    expect(sent.map(({ method }) => method)).toEqual(["rawProto"]);
  });

  // None leaves an entry to send. What waited for a move can go out now, and what a backup
  // replaced has to be read again.
  test.each([
    [
      "a cancelled folder move",
      { containerId: "ctr-1", method: "cancelContainerMove" },
      [...pbBytes(1, []), ...pbVarintField(2, 1)],
    ],
    [
      "a folder moved back by hand",
      { containerId: "ctr-1", method: "moveContainer", targetParentId: "root" },
      [...pbBytes(1, []), ...pbVarintField(3, 1)],
    ],
    [
      "a note moved back by hand",
      {
        method: "relinkDocument",
        params: { localId: "doc-1", targetContainerId: "ctr-1" },
      },
      pbVarintField(5, 1),
    ],
    [
      "a restored backup",
      { archiveBytes: new Uint8Array(1), method: "restoreBackup" },
      [],
    ],
    [
      "a backup restored in parts",
      { method: "finishBackupRestore", sessionId: "restore-1" },
      [],
    ],
  ] as const)("steps sync after %s", async (_, command, answer) => {
    const { runner, sent } = runnerAnswering((request) =>
      request.method === "syncKick"
        ? { kind: "syncKicked" }
        : { bytes: rpcOk([...answer]), kind: "rawProto" },
    );
    await runner.run(command);
    expect(sent.map(({ method }) => method)).toEqual(["rawProto", "syncKick"]);
  });

  test("rejects an answer that is not a frame", async () => {
    const { runner } = runnerAnswering(() => ({ kind: "closed" }));
    await expect(
      runner.run({ containerId: "ctr-1", method: "listDocuments" }),
    ).rejects.toThrow(/answered a frame with no frame/);
  });
});

describe("wipeRawProtoResponse", () => {
  test("zeroes the frame of an answer nobody waits for", () => {
    const bytes = rpcOk([1, 2, 3]);
    wipeRawProtoResponse({
      id: 7,
      ok: true,
      payload: { bytes, kind: "rawProto" },
    });
    expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  test("ignores everything else", () => {
    expect(() => {
      wipeRawProtoResponse(null);
      wipeRawProtoResponse({ id: 1, ok: false, error: "x" });
      wipeRawProtoResponse({ id: 1, ok: true, payload: { kind: "closed" } });
      wipeRawProtoResponse({
        id: 1,
        ok: true,
        payload: { bytes: "not bytes", kind: "rawProto" },
      });
    }).not.toThrow();
  });
});
