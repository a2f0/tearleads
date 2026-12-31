import { fireEvent, within } from "@testing-library/react";
import { interact } from "./dual-pane/dualPaneCore";
import { type Install, TIMEOUT } from "./identity/removedInstallKit";

export function engineOf(install: Install) {
  const client = install.engineClient();
  if (!client) throw new Error("Expected an engine.");
  return client;
}

/**
 * Runs `before` ahead of every request that opens this note, or any if null.
 * The request waits for it, and is refused if it throws.
 */
export function beforeOpening(
  install: Install,
  noteId: string | null,
  before: (creates: boolean, documentId?: string | null) => Promise<void>,
): void {
  const client = engineOf(install);
  const send = client.dispatch.bind(client);
  client.dispatch = (async (command: Parameters<typeof send>[0]) => {
    if (
      command.method === "openDocumentSession" &&
      (noteId === null || command.params.localId === noteId)
    ) {
      const { createIfMissing, documentId } = command.params;
      await before(createIfMissing !== false, documentId);
    }
    return send(command);
  }) as typeof client.dispatch;
}

/** Lets the list of documents wait until the returned function is called. */
export function holdDocumentList(install: Install): () => void {
  const client = engineOf(install);
  const send = client.dispatch.bind(client);
  const released = Promise.withResolvers<void>();
  client.dispatch = (async (command: Parameters<typeof send>[0]) => {
    const { method } = command;
    if (method === "digestDocuments" || method === "listAllDocuments") {
      await released.promise;
    }
    return send(command);
  }) as typeof client.dispatch;
  return released.resolve;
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

/** A note that is not open, or not yet, is shown without an editor. */
export function hasNoteEditor(root: HTMLElement): boolean {
  const name = /Notes editor/u;
  return within(root).queryByRole("textbox", { name }) !== null;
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
