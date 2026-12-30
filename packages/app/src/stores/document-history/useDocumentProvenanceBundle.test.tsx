import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient, FileSaver, Tearleads } from "@tearleads/client-sdk";
import * as EngineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as FileSaverCtx from "../../providers/file-saver/FileSaverProvider";
import { useDocumentProvenanceBundle } from "./useDocumentProvenanceBundle";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

const SAMPLE_REPORT_JSON = JSON.stringify({
  apiOrigin: "https://api.tearleads.test",
  contributors: [],
  documentId: "doc-1",
  exportedAt: "2026-06-01T00:00:00.000Z",
  logs: [],
  organizationId: "org-1",
  replayedOpCount: 3,
  replayedPeerCount: 1,
  status: "verified",
  updates: [],
  usedEmbeddedTrustManifest: false,
  verifiedLeafCount: 5,
});

function mockFileSaver(): FileSaver {
  const saver: FileSaver = {
    saveFile: async () => undefined,
  };
  const spy = spyOn(FileSaverCtx, "useFileSaver").mockReturnValue(saver);
  restorers.push(() => spy.mockRestore());
  return saver;
}

function makeTearleads(online: boolean): Tearleads {
  return { network: { online } } as unknown as Tearleads;
}

test("refuses export immediately when offline", () => {
  mockFileSaver();
  const engineClient = {
    dispatch: async () => {
      throw new Error("should not dispatch while offline");
    },
  } as unknown as EngineClient;
  const { result } = renderHook(() =>
    useDocumentProvenanceBundle({
      apiBaseUrl: "https://api.tearleads.test",
      engineClient,
      localId: "doc-local-1",
      tearleads: makeTearleads(false),
    }),
  );

  act(() => {
    result.current.exportBundle();
  });

  expect(result.current.state).toEqual({
    action: "export",
    message: "Can't export a witnessed .tlproof bundle while offline.",
    status: "error",
  });
});

test("refuses oversized .tlproof file before reading file.text()", async () => {
  mockFileSaver();
  let textReadCalled = false;
  let dispatchCalled = false;
  const oversized = {
    name: "huge.tlproof",
    size: 64 * 1024 * 1024 + 1,
    text: async () => {
      textReadCalled = true;
      return "{}";
    },
  } as unknown as File;
  const engineClient = {
    dispatch: async () => {
      dispatchCalled = true;
      throw new Error("should not dispatch oversized file");
    },
  } as unknown as EngineClient;
  const { result } = renderHook(() =>
    useDocumentProvenanceBundle({
      apiBaseUrl: "https://api.tearleads.test",
      engineClient,
      localId: "doc-local-1",
      tearleads: makeTearleads(true),
    }),
  );

  act(() => {
    result.current.verifyBundleFile(oversized);
  });

  await waitFor(() => {
    expect(result.current.state.status).toBe("error");
  });
  expect(textReadCalled).toBe(false);
  expect(dispatchCalled).toBe(false);
  expect(result.current.state).toEqual({
    action: "verify",
    message: "Provenance bundle exceeds the 64 MiB verification limit.",
    status: "error",
  });
});

test("aborts in-flight export and resets state when localId changes", async () => {
  mockFileSaver();
  let observedSignal: AbortSignal | undefined;
  let rejectMutation: ((err: unknown) => void) | undefined;
  const summarySpy = spyOn(
    EngineWorkflows,
    "loadEngineDocumentSummary",
  ).mockResolvedValue({ documentId: "doc-server-1" } as never);
  const authSpy = spyOn(
    EngineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined as never);
  const mutSpy = spyOn(
    EngineWorkflows,
    "runEngineRemoteContainerMutation",
  ).mockImplementation((_client, _params, opts) => {
    observedSignal = opts?.signal;
    return new Promise((_resolve, reject) => {
      rejectMutation = reject;
    });
  });
  restorers.push(
    () => summarySpy.mockRestore(),
    () => authSpy.mockRestore(),
    () => mutSpy.mockRestore(),
  );

  const engineClient = {} as unknown as EngineClient;
  const tearleads = makeTearleads(true);
  const { result, rerender } = renderHook(
    (props: { localId: string }) =>
      useDocumentProvenanceBundle({
        apiBaseUrl: "https://api.tearleads.test",
        engineClient,
        localId: props.localId,
        tearleads,
      }),
    { initialProps: { localId: "doc-1" } },
  );

  act(() => {
    result.current.exportBundle();
  });
  await waitFor(() => {
    expect(observedSignal).toBeDefined();
  });
  expect(result.current.state.status).toBe("exporting");
  expect(observedSignal?.aborted).toBe(false);

  rerender({ localId: "doc-2" });
  expect(observedSignal?.aborted).toBe(true);
  expect(result.current.state).toEqual({ status: "idle" });

  // Late rejection from the aborted run must not flip state to error.
  act(() => {
    rejectMutation?.(new Error("aborted"));
  });
  await Promise.resolve();
  expect(result.current.state).toEqual({ status: "idle" });
});

test("ignores superseded verify completion when a newer verify runs", async () => {
  mockFileSaver();
  const pending: Array<(val: unknown) => void> = [];
  const engineClient = {
    dispatch: () =>
      new Promise((resolve) => {
        pending.push(resolve);
      }),
  } as unknown as EngineClient;
  const { result } = renderHook(() =>
    useDocumentProvenanceBundle({
      apiBaseUrl: "https://api.tearleads.test",
      engineClient,
      localId: "doc-local-1",
      tearleads: makeTearleads(true),
    }),
  );

  const file1 = new File(["{}"], "first.tlproof", { type: "application/json" });
  const file2 = new File(["{}"], "second.tlproof", {
    type: "application/json",
  });

  act(() => {
    result.current.verifyBundleFile(file1);
  });
  await waitFor(() => {
    expect(pending.length).toBe(1);
  });

  act(() => {
    result.current.verifyBundleFile(file2);
  });
  await waitFor(() => {
    expect(pending.length).toBe(2);
  });

  // Resolve the superseded first verify with an error response — must be ignored.
  await act(async () => {
    pending[0]?.({ kind: "unexpected" });
    await Promise.resolve();
  });
  expect(result.current.state).toEqual({
    fileName: "second.tlproof",
    runId: 2,
    status: "verifying",
  });

  // Resolve the active second verify — transitions cleanly to verified.
  await act(async () => {
    pending[1]?.({
      kind: "provenanceBundleVerified",
      result: { reportJson: SAMPLE_REPORT_JSON },
    });
    await Promise.resolve();
  });
  expect(result.current.state.status).toBe("verified");
  if (result.current.state.status === "verified") {
    expect(result.current.state.fileName).toBe("second.tlproof");
  }
});

test("does not write exported plaintext file if cancelled right as engine resolves", async () => {
  let savedCount = 0;
  const saver: FileSaver = {
    saveFile: async () => {
      savedCount += 1;
    },
  };
  const saverSpy = spyOn(FileSaverCtx, "useFileSaver").mockReturnValue(saver);
  let resolveMutation:
    | ((val: Readonly<Record<string, unknown>>) => void)
    | undefined;
  const summarySpy = spyOn(
    EngineWorkflows,
    "loadEngineDocumentSummary",
  ).mockResolvedValue({ documentId: "doc-server-1" } as never);
  const authSpy = spyOn(
    EngineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined as never);
  const mutSpy = spyOn(
    EngineWorkflows,
    "runEngineRemoteContainerMutation",
  ).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveMutation = resolve;
      }),
  );
  restorers.push(
    () => saverSpy.mockRestore(),
    () => summarySpy.mockRestore(),
    () => authSpy.mockRestore(),
    () => mutSpy.mockRestore(),
  );

  const engineClient = {} as unknown as EngineClient;
  const { result } = renderHook(() =>
    useDocumentProvenanceBundle({
      apiBaseUrl: "https://api.tearleads.test",
      engineClient,
      localId: "doc-1",
      tearleads: makeTearleads(true),
    }),
  );

  act(() => {
    result.current.exportBundle();
  });
  await waitFor(() => {
    expect(resolveMutation).toBeDefined();
  });

  act(() => {
    result.current.reset();
    resolveMutation?.({
      bundleJson: '{"format":"tearleads.provenance-bundle.v1"}',
      report: JSON.parse(SAMPLE_REPORT_JSON),
    });
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(savedCount).toBe(0);
  expect(result.current.state).toEqual({ status: "idle" });
});
