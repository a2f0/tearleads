import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type DocumentSnapshot,
  type DocumentStore,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useContext, useEffect } from "react";
import { DOCUMENT_RELINKED_LABELS } from "../../components/shared/DocumentRelinkedNotice";
import { DOCUMENT_UNSAVED_LABELS } from "../../components/shared/DocumentUnsavedNotice";
import * as SdkProvider from "../../providers/sdk/TearleadsProvider";
import {
  DocumentContext,
  DocumentsProvider,
  useDocument,
} from "./DocumentsProvider";

afterEach(cleanup);

function createEditableStore(
  base: DocumentStore,
): DocumentStore & { change: (next: Partial<DocumentSnapshot>) => void } {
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
    change: (next) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

function mockSdk() {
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
  return {
    client,
    restore: () => {
      runtime.mockRestore();
      sdk.mockRestore();
      client.dispose();
    },
  };
}

test("a view another pane relinked goes read-only and reopens on request", async () => {
  const { client, restore } = mockSdk();
  const initialStore = createEditableStore(
    client.documents.open({
      documentId: "remote-note",
      localId: "relinked-note",
    }),
  );
  const replacement = createEditableStore(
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
      initialStore.change({ canWrite: false, relinkedElsewhere: true });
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
    restore();
  }
});

test("a view says that its changes are not saved until they are", async () => {
  const { client, restore } = mockSdk();
  const store = createEditableStore(
    client.documents.open({ documentId: "remote-note", localId: "unsaved" }),
  );
  const openSpy = spyOn(client.documents, "open").mockReturnValue(store);
  try {
    const view = render(
      <DocumentsProvider localId="unsaved" documentId="remote-note">
        <textarea defaultValue="typed" />
      </DocumentsProvider>,
    );
    expect(view.queryByRole("alert")).toBeNull();
    for (const unsaved of ["refused", "read-only", "deleted"] as const) {
      await act(async () => store.change({ unsaved }));
      expect(view.getByRole("alert").textContent).toBe(
        DOCUMENT_UNSAVED_LABELS[unsaved],
      );
      // The text stays, so that it can be copied.
      expect(view.getByDisplayValue("typed")).toBeTruthy();
    }
    await act(async () => store.change({ unsaved: undefined }));
    expect(view.queryByRole("alert")).toBeNull();
  } finally {
    openSpy.mockRestore();
    restore();
  }
});
