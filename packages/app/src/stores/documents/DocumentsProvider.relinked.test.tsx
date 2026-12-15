import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type DocumentStore,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useContext, useEffect } from "react";
import { DOCUMENT_RELINKED_LABELS } from "../../components/shared/DocumentRelinkedNotice";
import * as SdkProvider from "../../providers/sdk/TearleadsProvider";
import {
  DocumentContext,
  DocumentsProvider,
  useDocument,
} from "./DocumentsProvider";

afterEach(cleanup);

function createEditableStoreWithSupersede(
  base: DocumentStore,
): DocumentStore & { supersede: () => void } {
  const listeners = new Set<() => void>();
  let snapshot = { ...base.getSnapshot(), canWrite: true };
  return {
    ...base,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    supersede: () => {
      snapshot = { ...snapshot, canWrite: false, relinkedElsewhere: true };
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

test("a view another pane relinked goes read-only and reopens on request", async () => {
  const client = createEngineRuntimeShell({
    blobStore: createMemoryBlobStore(),
  });
  client.network.setOnline(false);
  const sdk = spyOn(SdkProvider, "useTearleads").mockReturnValue(client);
  const input = client.runtime.input();
  const runtime = spyOn(SdkProvider, "useTearleadsRuntime").mockReturnValue({
    ...input,
    auth: { ...input.auth, authToken: null },
    infra: { ...input.infra, dbId: null },
  });
  const initialStore = createEditableStoreWithSupersede(
    client.documents.open({
      documentId: "remote-note",
      localId: "relinked-note",
    }),
  );
  const replacement = createEditableStoreWithSupersede(
    client.documents.open({
      documentId: "replacement-remote-note",
      localId: "replacement-note",
    }),
  );
  const openSpy = spyOn(client.documents, "open").mockReturnValue(initialStore);
  const stores: DocumentStore[] = [];
  let mounts = 0;
  function Editor() {
    const store = useContext(DocumentContext);
    const document = useDocument();
    useEffect(() => {
      mounts += 1;
      if (store) stores.push(store);
    }, [store]);
    return <p>{document.canWrite ? "editable" : "read-only"}</p>;
  }
  try {
    const view = render(
      <DocumentsProvider localId="relinked-note" documentId="remote-note">
        <Editor />
      </DocumentsProvider>,
    );
    expect(view.queryByRole("status")).toBeNull();
    expect(view.getByText("editable")).toBeTruthy();
    await act(async () => {
      initialStore.supersede();
    });
    expect(view.getByRole("status").textContent).toContain(
      DOCUMENT_RELINKED_LABELS.message,
    );
    expect(view.getByText("read-only")).toBeTruthy();
    expect(mounts).toBe(1);

    // The relinked record's store now answers for this document.
    expect(replacement).not.toBe(initialStore);
    openSpy.mockReturnValue(replacement);
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: DOCUMENT_RELINKED_LABELS.reopen }),
      );
    });
    // Reopening remounts the view on the store resolved again.
    expect(mounts).toBe(2);
    expect(stores.at(-1)).toBe(replacement);
    expect(view.queryByRole("status")).toBeNull();
    expect(view.getByText("editable")).toBeTruthy();
  } finally {
    openSpy.mockRestore();
    runtime.mockRestore();
    sdk.mockRestore();
    client.dispose();
  }
});
