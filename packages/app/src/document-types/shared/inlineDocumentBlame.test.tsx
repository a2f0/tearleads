import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "@tearleads/client-sdk";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import * as IdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import { DocumentHistoryViewContext } from "../../stores/document-history/historicalDocumentView";
import {
  DocumentIsHistoricalContext,
  DocumentLocalIdContext,
} from "../../stores/documents/DocumentsProvider";
import { NoteEditorFields } from "../note/NoteEditorFields";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "./StructuredDocument";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
});

function createFakeBlameEngineClient(): {
  client: EngineClient;
  dispatched: EngineClientCommand[];
} {
  const dispatched: EngineClientCommand[] = [];
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      dispatched.push(command);
      if (command.method === "inspectDocumentBlame") {
        return {
          kind: "documentBlame" as const,
          result: {
            blame: {
              contributors: [
                {
                  opCount: 6,
                  writerKeyFingerprint: "fp-alice",
                  writerUserId: "alice",
                },
              ],
              documentKind: "contact",
              fieldBlame: [
                {
                  fieldKey: "firstName",
                  writerKeyFingerprint: "fp-alice",
                  writerUserId: "alice",
                },
                {
                  fieldKey: "lastName",
                  writerKeyFingerprint: null,
                  writerUserId: null,
                },
              ],
              rowBlame: [],
              textBlame: {
                ranges: [
                  {
                    authorityKind: "direct",
                    endIndex: 5,
                    startIndex: 0,
                    text: "Hello",
                    writerKeyFingerprint: "fp-alice",
                    writerUserId: "alice",
                  },
                ],
                totalCharacterCount: 5,
                unattributedCharacterCount: 0,
                writers: [
                  {
                    characterCount: 5,
                    writerKeyFingerprint: "fp-alice",
                    writerUserId: "alice",
                  },
                ],
              },
            },
            localId: command.params.localId,
            stopCount: 1,
            stopIndex: 0,
          },
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    getRevisions: async () => [],
    getSnapshot: () => ({
      error: null,
      revision: null,
      slice: "runtime",
      state: null,
      status: "loading",
    }),
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    refreshSlice: async () => {
      throw new Error("not used");
    },
    subscribe: () => () => undefined,
  } as unknown as EngineClient;
  return { client, dispatched };
}

function mockEngineClient(client: EngineClient): void {
  const spy = spyOn(
    IdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  restorers.push(() => spy.mockRestore());
}

describe("inline document blame toggles", () => {
  test("StructuredDocument toggles Field Blame banner and per-field verified badges", async () => {
    const { client, dispatched } = createFakeBlameEngineClient();
    mockEngineClient(client);
    const view = render(
      <DocumentLocalIdContext.Provider value="doc-struct-1">
        <WindowMenuProvider>
          <WindowToolBar />
          <StructuredDocument
            fields={
              <StructuredDocumentReadFields
                fields={[
                  { fieldKey: "firstName", label: "First Name", value: "Ada" },
                  { label: "Last Name", value: "Lovelace" },
                ]}
              />
            }
          />
        </WindowMenuProvider>
      </DocumentLocalIdContext.Provider>,
    );

    const toggle = await view.findByRole("button", { name: "Show Blame" });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(view.getByRole("region", { name: "Field blame" })).toBeTruthy();
      expect(view.getAllByText("Set by alice").length).toBeGreaterThanOrEqual(
        2,
      );
      expect(view.getAllByText("Unattributed").length).toBeGreaterThanOrEqual(
        2,
      );
    });
    expect(dispatched).toEqual([
      { method: "inspectDocumentBlame", params: { localId: "doc-struct-1" } },
    ]);

    fireEvent.click(view.getByRole("button", { name: "Hide Blame" }));
    expect(view.queryByRole("region", { name: "Field blame" })).toBeNull();
  });

  test("NoteEditorFields toggles inline blame prose view and restores editor on close", async () => {
    const { client } = createFakeBlameEngineClient();
    mockEngineClient(client);
    const view = render(
      <DocumentLocalIdContext.Provider value="doc-note-1">
        <WindowMenuProvider>
          <WindowToolBar />
          <NoteEditorFields
            attachments={[]}
            attachmentStatusBySlotId={{}}
            attachmentStorageKeyBySlotId={{}}
            canAttach={false}
            dragActive={false}
            fileInputId="note-file-input"
            fileInputRef={{ current: null }}
            handleDownloadAttachment={() => undefined}
            handleDragEnter={() => undefined}
            handleDragLeave={() => undefined}
            handleDragOver={() => undefined}
            handleDrop={() => undefined}
            handleRemoveAttachment={() => undefined}
            handleSelectedFiles={() => undefined}
            imageUrlBySlotId={{}}
            ready
            readOnly={false}
            setText={() => undefined}
            syncing={false}
            text="Hello"
          />
        </WindowMenuProvider>
      </DocumentLocalIdContext.Provider>,
    );

    expect(view.getByRole("textbox")).toBeTruthy();
    fireEvent.click(await view.findByRole("button", { name: "Show Blame" }));

    await waitFor(() => {
      const region = view.getByRole("region", { name: "Note blame" });
      expect(region.textContent).toContain("Hello");
      expect(region.textContent).toContain("alice");
    });
    expect(view.queryByRole("textbox")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Close Blame" }));
    expect(view.queryByRole("region", { name: "Note blame" })).toBeNull();
    expect(view.getByRole("textbox")).toBeTruthy();
  });

  test("suppresses live Show Blame action inside historical document previews", () => {
    const { client, dispatched } = createFakeBlameEngineClient();
    mockEngineClient(client);

    // PastDocumentVersion clears DocumentHistoryViewContext for nested docs and
    // sets DocumentIsHistoricalContext=true while DocumentLocalIdContext remains
    // set to the live document id.
    const pastView = render(
      <DocumentLocalIdContext.Provider value="doc-live-1">
        <DocumentIsHistoricalContext.Provider value={true}>
          <WindowMenuProvider>
            <WindowToolBar />
            <StructuredDocument
              fields={
                <StructuredDocumentReadFields
                  fields={[
                    {
                      fieldKey: "firstName",
                      label: "First Name",
                      value: "Ada",
                    },
                  ]}
                />
              }
            />
          </WindowMenuProvider>
        </DocumentIsHistoricalContext.Provider>
      </DocumentLocalIdContext.Provider>,
    );
    expect(pastView.queryByRole("button", { name: "Show Blame" })).toBeNull();
    expect(dispatched).toEqual([]);
    pastView.unmount();

    // Direct DocumentHistoryViewContext wrapper also suppresses live blame.
    const directHistoryView = render(
      <DocumentLocalIdContext.Provider value="doc-live-1">
        <DocumentHistoryViewContext.Provider
          value={{
            attachments: [],
            documentKind: "contact",
            fieldValidationIssues: [],
            rows: [],
            structuredFields: { firstName: "Ada" },
            text: "",
            title: "Ada",
          }}
        >
          <WindowMenuProvider>
            <WindowToolBar />
            <StructuredDocument
              fields={
                <StructuredDocumentReadFields
                  fields={[
                    {
                      fieldKey: "firstName",
                      label: "First Name",
                      value: "Ada",
                    },
                  ]}
                />
              }
            />
          </WindowMenuProvider>
        </DocumentHistoryViewContext.Provider>
      </DocumentLocalIdContext.Provider>,
    );
    expect(
      directHistoryView.queryByRole("button", { name: "Show Blame" }),
    ).toBeNull();
    expect(dispatched).toEqual([]);
  });
});
