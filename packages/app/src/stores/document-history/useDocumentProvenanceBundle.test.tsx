import { expect, mock, spyOn, test } from "bun:test";
import type { EngineClient, FileSaver, Tearleads } from "@tearleads/client-sdk";
import * as EngineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, renderHook, waitFor } from "@testing-library/react";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import * as FileSaverCtx from "../../providers/file-saver/FileSaverProvider";
import { useDocumentProvenanceBundle } from "./useDocumentProvenanceBundle";

const restores = undoAfterEach();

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

/** Counts the files that are saved. */
function mockFileSaver() {
  const saveFile = mock<FileSaver["saveFile"]>(async () => undefined);
  restores.push(
    spyOn(FileSaverCtx, "useFileSaver").mockReturnValue({ saveFile }),
  );
  return saveFile;
}

/** An export that waits for the test to settle the request it makes. */
function mockPendingExport() {
  const request = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const mutation = spyOn(
    EngineWorkflows,
    "runEngineRemoteContainerMutation",
  ).mockImplementation(() => request.promise);
  restores.push(
    mutation,
    spyOn(EngineWorkflows, "loadEngineDocumentSummary").mockResolvedValue({
      documentId: "doc-server-1",
    } as never),
    spyOn(
      EngineWorkflows,
      "ensureAuthenticatedEngineSyncSession",
    ).mockResolvedValue(undefined as never),
  );
  return { mutation, request };
}

function renderBundle(
  dispatch: () => Promise<unknown>,
  { online = true }: { readonly online?: boolean } = {},
) {
  const engineClient = { dispatch } as unknown as EngineClient;
  const tearleads = { network: { online } } as unknown as Tearleads;
  return renderHook(
    (props: { localId: string }) =>
      useDocumentProvenanceBundle({
        apiBaseUrl: "https://api.tearleads.test",
        engineClient,
        localId: props.localId,
        tearleads,
      }),
    { initialProps: { localId: "doc-1" } },
  );
}

test("refuses export immediately when offline", () => {
  mockFileSaver();
  const dispatch = mock(async () => null);
  const { result } = renderBundle(dispatch, { online: false });

  act(() => {
    result.current.exportBundle();
  });

  expect(result.current.state).toEqual({
    action: "export",
    message: "Can't export a witnessed .tlproof bundle while offline.",
    status: "error",
  });
  expect(dispatch).not.toHaveBeenCalled();
});

test("refuses oversized .tlproof file before reading file.text()", async () => {
  mockFileSaver();
  const text = mock(async () => "{}");
  const dispatch = mock(async () => null);
  const oversized = {
    name: "huge.tlproof",
    size: 64 * 1024 * 1024 + 1,
    text,
  } as unknown as File;
  const { result } = renderBundle(dispatch);

  act(() => {
    result.current.verifyBundleFile(oversized);
  });

  await waitFor(() => {
    expect(result.current.state.status).toBe("error");
  });
  expect(text).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(result.current.state).toEqual({
    action: "verify",
    message: "Provenance bundle exceeds the 64 MiB verification limit.",
    status: "error",
  });
});

test("aborts in-flight export and resets state when localId changes", async () => {
  mockFileSaver();
  const { mutation, request } = mockPendingExport();
  const { result, rerender } = renderBundle(async () => null);

  act(() => {
    result.current.exportBundle();
  });
  await waitFor(() => {
    expect(mutation).toHaveBeenCalledTimes(1);
  });
  const signal = mutation.mock.calls[0]?.[2]?.signal;
  expect(result.current.state.status).toBe("exporting");
  expect(signal?.aborted).toBe(false);

  rerender({ localId: "doc-2" });
  expect(signal?.aborted).toBe(true);
  expect(result.current.state).toEqual({ status: "idle" });

  // Late rejection from the aborted run must not flip state to error.
  act(() => {
    request.reject(new Error("aborted"));
  });
  await Promise.resolve();
  expect(result.current.state).toEqual({ status: "idle" });
});

test("ignores superseded verify completion when a newer verify runs", async () => {
  mockFileSaver();
  const pending: Array<(val: unknown) => void> = [];
  const { result } = renderBundle(
    () =>
      new Promise((resolve) => {
        pending.push(resolve);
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
  const saveFile = mockFileSaver();
  const { mutation, request } = mockPendingExport();
  const { result } = renderBundle(async () => null);

  act(() => {
    result.current.exportBundle();
  });
  await waitFor(() => {
    expect(mutation).toHaveBeenCalledTimes(1);
  });

  act(() => {
    result.current.reset();
    request.resolve({
      bundleJson: '{"format":"tearleads.provenance-bundle.v1"}',
      report: JSON.parse(SAMPLE_REPORT_JSON),
    });
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(saveFile).not.toHaveBeenCalled();
  expect(result.current.state).toEqual({ status: "idle" });
});
