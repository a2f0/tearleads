import { afterEach, expect, spyOn, test } from "bun:test";
import { WindowMenuProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  bootRealEngineAppRuntime,
  listEngineContainerDocumentIds,
} from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { Notes } from "../../mini-apps/notes/Notes";
import { LogProvider } from "../../providers/logging/LogProvider";
import {
  type AppDocumentContextValue,
  DocumentsProvider,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import { ATTACH_FAILED_LABEL } from "../shared/AttachmentPreviewNotice";

afterEach(cleanup);

const FOLDER_ID = "22222222-2222-4222-8222-222222222222";

test("a note says that a file is not attached until one is, also after it was closed", async () => {
  const shown: {
    document: AppDocumentContextValue | null;
    open: (localId: string | null) => void;
  } = { document: null, open: () => undefined };

  function Probe() {
    shown.document = useDocument();
    return null;
  }

  function OpenNote() {
    const [localId, setLocalId] = useState<string | null>("note-first");
    shown.open = setLocalId;
    if (localId === null) return null;
    return (
      <DocumentsProvider containerId={FOLDER_ID} localId={localId}>
        <Probe />
        <Notes containerId={FOLDER_ID} localId={localId} />
      </DocumentsProvider>
    );
  }

  const { client, unmount } = await bootRealEngineAppRuntime({
    children: (
      <LogProvider>
        <WindowMenuProvider>
          <OpenNote />
        </WindowMenuProvider>
      </LogProvider>
    ),
    rootContainerId: FOLDER_ID,
    runtimePeerSeed: "note-attach-failure",
  });

  const fileInput = () =>
    document.querySelector<HTMLInputElement>('input[type="file"]');
  const choose = () =>
    fireEvent.change(fileInput() as Element, {
      target: { files: [new File(["bytes"], "plan.txt")] },
    });
  const open = async (localId: string) => {
    act(() => shown.open(localId));
    await waitFor(() => expect(fileInput()?.disabled).toBe(false), {
      timeout: 10_000,
    });
  };
  /** Waits until the engine and the page have let go of a note. */
  const closed = (localId: string) =>
    waitFor(async () => {
      const answer = await client.dispatch({
        localId,
        method: "closeDocumentSession",
      });
      if (answer.kind !== "documentSessionClosed") throw new Error(answer.kind);
      expect(answer.result.closed).toBe(false);
    });
  const notice = () => screen.queryByText(ATTACH_FAILED_LABEL);

  try {
    await open("note-first");
    expect(notice()).toBeNull();

    const send = client.dispatch.bind(client);
    const refusal = spyOn(client, "dispatch").mockImplementation((command) =>
      send(
        command.method === "applyDocumentSessionEdit"
          ? { method: "listContainers" }
          : command,
      ),
    );
    choose();
    await screen.findByText(ATTACH_FAILED_LABEL);
    refusal.mockRestore();

    // The first text saves the new note under the id it already had.
    await act(async () => {
      await shown.document?.setText("A new title");
      shown.document?.requestSync();
    });
    expect(shown.document?.text).toBe("A new title");
    expect(await listEngineContainerDocumentIds(client, FOLDER_ID)).toContain(
      "note-first",
    );
    expect(notice()).not.toBeNull();

    await open("note-second");
    expect(notice()).toBeNull();

    await closed("note-first");
    await open("note-first");
    expect(shown.document?.text).toBe("A new title");
    expect(notice()).not.toBeNull();

    act(() => shown.open(null));
    await closed("note-first");
    await open("note-first");
    expect(notice()).not.toBeNull();

    choose();
    await waitFor(() => expect(shown.document?.attachments).toHaveLength(1));
    await waitFor(() => expect(notice()).toBeNull());
  } finally {
    unmount();
  }
}, 30_000);
