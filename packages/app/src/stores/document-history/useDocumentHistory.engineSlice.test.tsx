import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineSliceStateMap, Tearleads } from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  createSliceSnapshotTransport,
  EngineHostOnlyProviders,
  openMemoryEngineHost,
} from "../../../test/helpers/engine/engineSliceTestHarness";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import {
  type DocumentHistoryControls,
  useDocumentHistory,
} from "./useDocumentHistory";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useDocumentHistory consumes live Rust document-history slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let updates: EngineSliceStateMap["document-history"]["updates"] = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      id: "upd-1",
      origin: "local",
      rekeyCount: 0,
      status: "synced",
      updateId: "srv-1",
    },
  ];
  const requestedLocalIds: Array<string | undefined> = [];

  const { invalidate, transport } = createSliceSnapshotTransport(
    "document-history",
    (params) => {
      requestedLocalIds.push(params?.localId);
      return {
        revision,
        slice: "document-history",
        state: {
          attributionSpans: [],
          localId: params?.localId ?? null,
          updates,
        },
      };
    },
  );

  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue({
    documents: {
      openHistory: async () => null,
      subscribe: () => () => undefined,
    },
  } as unknown as Tearleads);
  const runtimeSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { dbStatus: "idle", execSql: {} },
    state: { domainScope: {} },
  } as unknown as Runtime.RuntimeSnapshot);
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );

  const captured: {
    controls: DocumentHistoryControls | null;
    host: EngineHostContextValue | null;
  } = {
    controls: null,
    host: null,
  };

  function Probe({ localId }: { readonly localId: string }) {
    captured.host = useOptionalEngineHost();
    captured.controls = useDocumentHistory(localId);
    return null;
  }

  const hostConfig = createSliceHostConfig(transport);

  const view = render(
    <EngineHostOnlyProviders hostConfig={hostConfig}>
      <Probe localId="doc-history-1" />
    </EngineHostOnlyProviders>,
  );

  expect(captured.controls?.engineSlice).toBeNull();

  await openMemoryEngineHost(captured.host, "doc-history-slice-test");

  await waitFor(() => {
    expect(captured.controls?.engineSlice?.status).toBe("ready");
    expect(
      captured.controls?.engineSlice?.state?.updates.map((u) => u.id),
    ).toEqual(["upd-1"]);
  });
  expect(requestedLocalIds.at(-1)).toBe("doc-history-1");

  // Push invalidation refreshes document-history slice reactively.
  revision = 2;
  updates = [
    ...updates,
    {
      createdAt: "2026-01-02T00:00:00Z",
      id: "upd-2",
      origin: "remote",
      rekeyCount: 0,
      status: "synced",
      updateId: "srv-2",
    },
  ];
  act(() => {
    invalidate();
  });

  await waitFor(() => {
    expect(captured.controls?.engineSlice?.revision).toBe(2);
    expect(
      captured.controls?.engineSlice?.state?.updates.map((u) => u.id),
    ).toEqual(["upd-1", "upd-2"]);
  });

  // Closing the Rust engine clears engineSlice seamlessly.
  await closeMemoryEngineHost(captured.host);
  expect(captured.controls?.engineSlice).toBeNull();

  view.unmount();
});
