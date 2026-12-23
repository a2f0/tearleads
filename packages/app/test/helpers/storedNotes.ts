import { fireEvent, within } from "@testing-library/react";
import { interact } from "./dual-pane/dualPaneCore";
import { type Install, TIMEOUT } from "./removedInstallKit";

export function engineOf(install: Install) {
  const client = install.engineClient();
  if (!client) throw new Error("Expected an engine.");
  return client;
}

/** The local ID and the text of every note that the install has stored. */
export async function storedNotes(install: Install) {
  const client = engineOf(install);
  const listed = await client.dispatch({
    method: "listAllDocuments",
    options: {},
  });
  if (listed.kind !== "allDocuments") throw new Error("Expected documents.");
  const notes: { readonly localId: string; readonly text: string }[] = [];
  for (const { documentKind, localId } of listed.result.documents) {
    if (documentKind !== "note") continue;
    const read = await client.dispatch({ localId, method: "readDocument" });
    if (read.kind === "documentRead") {
      notes.push({ localId, text: read.document.text });
    }
  }
  return notes;
}

export async function storedNoteTexts(install: Install): Promise<string[]> {
  return (await storedNotes(install)).map(({ text }) => text);
}

export function findNoteEditor(root: HTMLElement) {
  return within(root).findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: /Notes editor/u },
    TIMEOUT,
  );
}

export async function typeNote(root: HTMLElement, text: string) {
  const editor = await findNoteEditor(root);
  await interact(() => {
    fireEvent.change(editor, { target: { value: text } });
  });
}
