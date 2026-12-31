import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "@tearleads/client-sdk";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import * as IdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { DocumentHistoryViewContext } from "../../../stores/document-history/historicalDocumentView";
import {
  DocumentIsHistoricalContext,
  DocumentLocalIdContext,
} from "../../../stores/documents/DocumentsProvider";
import { DriverLicenseFields } from "../../drivers-license/DriverLicense";
import { NoteEditorFields } from "../../note/NoteEditorFields";
import { SuppressDocumentFind } from "../find/DocumentFindScope";
import {
  StructuredDocument,
  StructuredDocumentReadFields,
} from "../structured/StructuredDocument";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
});

function createFakeBlameEngineClient(
  fieldBlame: ReadonlyArray<{
    readonly fieldKey: string;
    readonly writerKeyFingerprint: string | null;
    readonly writerUserId: string | null;
  }> = [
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
): {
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
              fieldBlame: [...fieldBlame],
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

function renderBlamePane(localId: string, children: ReactNode) {
  return render(
    <DocumentLocalIdContext.Provider value={localId}>
      <WindowMenuProvider>
        <WindowToolBar />
        {children}
      </WindowMenuProvider>
    </DocumentLocalIdContext.Provider>,
  );
}

describe("inline document blame toggles", () => {
  test("StructuredDocument toggles Field Blame banner and per-field verified badges", async () => {
    const { client, dispatched } = createFakeBlameEngineClient([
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
      {
        fieldKey: "kind",
        writerKeyFingerprint: "fp-bob",
        writerUserId: "bob",
      },
    ]);
    mockEngineClient(client);
    const view = renderBlamePane(
      "doc-struct-1",
      <StructuredDocument
        fields={
          <StructuredDocumentReadFields
            fields={[
              { fieldKey: "firstName", label: "First Name", value: "Ada" },
              {
                fieldKey: "lastName",
                label: "Last Name",
                value: "Lovelace",
              },
              // Synthetic row without fieldKey must not match stored field "kind".
              { label: "Kind", value: "contact" },
            ]}
          />
        }
      />,
    );

    const toggle = await view.findByRole("button", { name: "Show Blame" });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(view.getByRole("region", { name: "Field blame" })).toBeTruthy();
      expect(view.getAllByText("Set by alice")).toHaveLength(2);
      expect(view.getAllByText("Unattributed")).toHaveLength(2);
      // "Set by bob" appears only in the Field Blame banner, never on the synthetic Kind row.
      expect(view.getAllByText("Set by bob")).toHaveLength(1);
    });
    expect(dispatched).toEqual([
      { method: "inspectDocumentBlame", params: { localId: "doc-struct-1" } },
    ]);

    fireEvent.click(view.getByRole("button", { name: "Hide Blame" }));
    expect(view.queryByRole("region", { name: "Field blame" })).toBeNull();
  });

  test("real DriverLicenseFields attaches per-field badge when display label differs from fieldKey", async () => {
    const { client } = createFakeBlameEngineClient([
      {
        fieldKey: "licenseId",
        writerKeyFingerprint: "fp-alice",
        writerUserId: "alice",
      },
      {
        fieldKey: "expirationDate",
        writerKeyFingerprint: null,
        writerUserId: null,
      },
    ]);
    mockEngineClient(client);
    const view = renderBlamePane(
      "doc-dl-1",
      <StructuredDocument
        fields={
          <DriverLicenseFields
            fields={{
              expirationDate: "2030-01-01",
              licenseId: "DL-999",
            }}
            inputIds={{
              expirationDate: "dl-exp",
              licenseId: "dl-id",
            }}
            isEditing={false}
            onChange={() => undefined}
            ready
          />
        }
      />,
    );

    fireEvent.click(await view.findByRole("button", { name: "Show Blame" }));

    await waitFor(() => {
      expect(view.getByText("License ID Number")).toBeTruthy();
      // 1 in the Field Blame banner + 1 inline on the "License ID Number" row.
      expect(view.getAllByText("Set by alice")).toHaveLength(2);
      expect(view.getAllByText("Unattributed")).toHaveLength(2);
    });
  });

  const BASE_NOTE_PROPS = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: false,
    dragActive: false,
    fileInputRef: { current: null },
    handleDownloadAttachment: () => undefined,
    handleDragEnter: () => undefined,
    handleDragLeave: () => undefined,
    handleDragOver: () => undefined,
    handleDrop: () => undefined,
    handleRemoveAttachment: () => undefined,
    handleSelectedFiles: () => undefined,
    imageUrlBySlotId: {},
    ready: true,
    setText: () => undefined,
    syncing: false,
  } as const;

  test("NoteEditorFields toggles inline blame prose view and restores editor on close", async () => {
    const { client } = createFakeBlameEngineClient();
    mockEngineClient(client);
    const view = renderBlamePane(
      "doc-note-1",
      <NoteEditorFields
        {...BASE_NOTE_PROPS}
        fileInputId="note-file-input"
        readOnly={false}
        text="Hello"
      />,
    );

    expect(view.getByRole("textbox")).toBeTruthy();
    // Open Find first so we prove toggling Blame hides Find while NoteBody is unmounted.
    fireEvent.click(await view.findByRole("button", { name: "Find" }));
    expect(view.getByRole("searchbox")).toBeTruthy();

    fireEvent.click(await view.findByRole("button", { name: "Show Blame" }));

    await waitFor(() => {
      const region = view.getByRole("region", { name: "Note blame" });
      expect(region.textContent).toContain("Hello");
      expect(region.textContent).toContain("alice");
    });
    expect(view.queryByRole("textbox")).toBeNull();
    expect(view.queryByRole("searchbox")).toBeNull();
    expect(view.queryByRole("button", { name: "Find" })).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Close Blame" }));
    expect(view.queryByRole("region", { name: "Note blame" })).toBeNull();
    expect(view.getByRole("textbox")).toBeTruthy();
    expect(await view.findByRole("button", { name: "Find" })).toBeTruthy();
  });

  test("suppresses live Show Blame action inside historical document previews", () => {
    const { client, dispatched } = createFakeBlameEngineClient();
    mockEngineClient(client);

    const sampleStruct = (
      <StructuredDocument
        fields={
          <StructuredDocumentReadFields
            fields={[
              { fieldKey: "firstName", label: "First Name", value: "Ada" },
            ]}
          />
        }
      />
    );
    // PastDocumentVersion clears DocumentHistoryViewContext for nested docs and
    // sets DocumentIsHistoricalContext=true while DocumentLocalIdContext remains
    // set to the live document id.
    const pastView = renderBlamePane(
      "doc-live-1",
      <DocumentIsHistoricalContext.Provider value={true}>
        {sampleStruct}
      </DocumentIsHistoricalContext.Provider>,
    );
    expect(pastView.queryByRole("button", { name: "Show Blame" })).toBeNull();
    expect(dispatched).toEqual([]);
    pastView.unmount();

    // Direct DocumentHistoryViewContext wrapper also suppresses live blame.
    const directHistoryView = renderBlamePane(
      "doc-live-1",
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
        {sampleStruct}
      </DocumentHistoryViewContext.Provider>,
    );
    expect(
      directHistoryView.queryByRole("button", { name: "Show Blame" }),
    ).toBeNull();
    expect(dispatched).toEqual([]);
  });

  test("suppresses Show Blame on multiple embedded note previews inside SuppressDocumentFind", () => {
    const { client, dispatched } = createFakeBlameEngineClient();
    mockEngineClient(client);
    const view = render(
      <WindowMenuProvider>
        <WindowToolBar />
        <SuppressDocumentFind>
          <DocumentLocalIdContext.Provider value="doc-note-a">
            <NoteEditorFields
              {...BASE_NOTE_PROPS}
              fileInputId="note-file-a"
              readOnly
              text="First preview"
            />
          </DocumentLocalIdContext.Provider>
          <DocumentLocalIdContext.Provider value="doc-note-b">
            <NoteEditorFields
              {...BASE_NOTE_PROPS}
              fileInputId="note-file-b"
              readOnly
              text="Second preview"
            />
          </DocumentLocalIdContext.Provider>
        </SuppressDocumentFind>
      </WindowMenuProvider>,
    );
    expect(view.queryAllByRole("button", { name: "Show Blame" })).toEqual([]);
    expect(dispatched).toEqual([]);
  });
});
