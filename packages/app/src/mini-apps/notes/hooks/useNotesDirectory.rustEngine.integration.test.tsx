import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import { useState } from "react";
import { bootRealEngineAppRuntime } from "../../../../test/helpers/engine/rustEngineStoreTestHarness";
import {
  type AppDocumentContextValue,
  DocumentsProvider,
  useDocument,
} from "../../../stores/documents/DocumentsProvider";
import { useNotesDirectory } from "./useNotesDirectory";

afterEach(cleanup);

// More than the engine lists when a caller states no limit.
const NOTE_COUNT = 230;
const OLDEST = "note-0000";

const ROOT = "22222222-2222-4222-8222-222222222222";

function selectNoteRoute() {
  return undefined;
}

/** Writes as sync does: no document store hears of it. */
function writeNote(client: EngineClient, localId: string, text: string) {
  return client.dispatch({
    method: "saveDocument",
    params: {
      containerId: ROOT,
      documentKind: "note",
      localId,
      organizationId: "11111111-1111-4111-8111-111111111111",
      text,
    },
  });
}

test("Notes lists every note, and follows a rename of the oldest one", async () => {
  let directory: ReturnType<typeof useNotesDirectory> | null = null;
  let editor: AppDocumentContextValue | null = null;
  let openEditor: () => void = () => undefined;
  function Editor() {
    editor = useDocument();
    return null;
  }
  function Probe() {
    const [editing, setEditing] = useState(false);
    openEditor = () => setEditing(true);
    directory = useNotesDirectory({
      autoSelectInitialNote: false,
      explicitSelection: null,
      selectNoteRoute,
    });
    // The next oldest note, still outside the newest 200.
    return editing ? (
      <DocumentsProvider containerId={ROOT} localId="note-0001">
        <Editor />
      </DocumentsProvider>
    ) : null;
  }
  const titles = () => directory?.notes.map((note) => note.title) ?? [];
  const booted = await bootRealEngineAppRuntime({
    children: <Probe />,
    rootContainerId: ROOT,
    wasmDatabase: new Database(":memory:"),
  });
  try {
    await act(async () => {
      for (let index = 0; index < NOTE_COUNT; index += 1) {
        const localId = `note-${String(index).padStart(4, "0")}`;
        await writeNote(booted.client, localId, `Note ${index}`);
      }
    });
    await waitFor(() => expect(titles()).toHaveLength(NOTE_COUNT), {
      timeout: 10_000,
    });
    expect(titles().at(-1)).toBe("Note 0");

    // From another device.
    await act(() => writeNote(booted.client, OLDEST, "Renamed elsewhere"));
    await waitFor(() => expect(titles()[0]).toBe("Renamed elsewhere"));
    expect(titles()).toHaveLength(NOTE_COUNT);

    // Here, in an editor.
    act(() => openEditor());
    await waitFor(() => expect(editor?.canWrite).toBe(true));
    await act(async () => {
      await editor?.setText("Renamed here");
    });
    await waitFor(() => expect(titles()[0]).toBe("Renamed here"));
    expect(titles()).toHaveLength(NOTE_COUNT);
    expect(titles()).not.toContain("Note 1");
  } finally {
    booted.unmount();
  }
}, 60_000);

test("a new note goes to the verified root, not to the selected folder", async () => {
  const seen: Array<ReturnType<typeof useNotesDirectory>> = [];
  function Probe() {
    seen.push(
      useNotesDirectory({
        autoSelectInitialNote: false,
        explicitSelection: null,
        selectNoteRoute,
      }),
    );
    return null;
  }
  const booted = await bootRealEngineAppRuntime({
    children: <Probe />,
    rootContainerId: ROOT,
  });
  try {
    // What an unsigned answer to a sign-in could once do.
    act(() =>
      booted.tearleads.session.setContext({ containerId: "shared-folder" }),
    );
    expect(booted.tearleads.session.containerId).toBe("shared-folder");
    act(() => seen.at(-1)?.createNote());
    expect(seen.at(-1)?.notes.map((note) => note.containerId)).toEqual([ROOT]);
  } finally {
    booted.unmount();
  }
});
