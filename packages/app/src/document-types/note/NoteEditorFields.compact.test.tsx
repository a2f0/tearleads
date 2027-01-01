import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  createMemoryBlobStore,
  type DocumentAttachment,
  type DocumentStore,
} from "@tearleads/client-sdk";
import { WindowMenuProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { LogProvider } from "../../providers/logging/LogProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import * as Documents from "../../stores/documents/DocumentsProvider";
import { NoteEditorFields } from "./NoteEditorFields";
import {
  buildNoteEditorFields,
  type NoteEditorFieldsProps,
  noop,
  SAMPLE_IMAGE_ATTACHMENT,
  SAMPLE_PDF_ATTACHMENT,
} from "./noteEditorFields.testUtils";
import { useNoteEditorFields } from "./useNoteEditorFields";

const { DocumentContext } = Documents;
const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

function buildCompactNote(overrides: Partial<NoteEditorFieldsProps> = {}) {
  return buildNoteEditorFields({
    compactLayout: true,
    fileInputId: "compact-note-file-input",
    text: "Field notes",
    ...overrides,
  });
}

const imageAttachment = SAMPLE_IMAGE_ATTACHMENT;
const pdfAttachment = SAMPLE_PDF_ATTACHMENT;

test("compact read-only note with no attachments omits the attachments tray", () => {
  const view = render(buildCompactNote({ readOnly: true }));

  expect(view.container.querySelector(".note-document-dropzone")).toBeNull();
  expect(view.getByRole("article", { name: "Note (read only)" })).toBeTruthy();
});

test("compact editable note with no attachments shows a single-row bar without empty-state copy", () => {
  const view = render(buildCompactNote());

  expect(
    view.container.querySelector(".note-document-dropzone--compact"),
  ).toBeTruthy();
  expect(view.getByText("Attachments")).toBeTruthy();
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.queryByText("No attachments yet.")).toBeNull();

  // When a blob picker is available, both actions share the single row cleanly.
  view.rerender(buildCompactNote({ handleSelectBlob: noop }));
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Attach Existing" })).toBeTruthy();
  expect(view.queryByText("No attachments yet.")).toBeNull();
});

test("compact note with existing attachments starts collapsed and toggles open on demand", () => {
  const view = render(
    buildCompactNote({
      attachments: [imageAttachment, pdfAttachment],
      attachmentStatusBySlotId: {
        "slot-1": "syncing",
        "slot-2": "unavailable",
      },
      handleSelectBlob: noop,
    }),
  );

  const toggle = view.getByRole("button", { name: /Attachments · 2/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBeNull();
  // Highest-priority attention status surfaces even while collapsed.
  expect(within(toggle).getByText("Unavailable")).toBeTruthy();
  // List stays hidden until expanded so the note keeps the screen.
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();
  // Quick attach controls remain 1-tap accessible on the compact bar.
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Attach Existing" })).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(toggle).queryByText("Unavailable")).toBeNull();
  const list = view.getByRole("list", { name: "Attachments" });
  expect(toggle.getAttribute("aria-controls")).toBe(list.id);
  expect(within(list).getByText("diagram.png")).toBeTruthy();
  expect(within(list).getByText("spec.pdf")).toBeTruthy();
  expect(within(list).getByText("Syncing")).toBeTruthy();
  expect(within(list).getByText("Unavailable")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBeNull();
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();
});

test("a collapsed compact drawer reads as syncing while a lost copy is fetched", () => {
  const note = (syncing: boolean) =>
    buildCompactNote({
      attachments: [pdfAttachment],
      attachmentStatusBySlotId: { "slot-2": "unavailable" },
      syncing,
    });
  const view = render(note(false));
  const toggle = view.getByRole("button", { name: /Attachments · 1/u });
  expect(within(toggle).getByText("Unavailable")).toBeTruthy();

  view.rerender(note(true));
  expect(within(toggle).getByText("Syncing")).toBeTruthy();
  expect(within(toggle).queryByText("Unavailable")).toBeNull();
});

test("compact drawer auto-expands on attach and resets when cleared or switching notes", () => {
  const first = {} as DocumentStore;
  const second = {} as DocumentStore;
  const view = render(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 0 })}
    </DocumentContext.Provider>,
  );

  // Revision bumps before the new attachment snapshot lands; list opens as
  // soon as the attachment arrives instead of collapsing back to empty.
  view.rerender(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 1 })}
    </DocumentContext.Provider>,
  );
  view.rerender(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({
        attachments: [imageAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(view.getByRole("list", { name: "Attachments" })).toBeTruthy();

  // Switching to another note with attachments collapses the drawer again.
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({
        attachments: [pdfAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();

  // Expand then clear all attachments -> collapses back so a later arrival
  // does not pop open unasked.
  fireEvent.click(view.getByRole("button", { name: /Attachments · 1/u }));
  expect(view.getByRole("list", { name: "Attachments" })).toBeTruthy();
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 1 })}
    </DocumentContext.Provider>,
  );
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({
        attachments: [pdfAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
});

test("an in-flight attach started on note A does not expand note B after switching", async () => {
  let resolveAttachA!: () => void;
  let attachACalls = 0;
  const attachA = new Promise<void>((resolve) => {
    resolveAttachA = resolve;
  });
  const docState = new Map<
    string,
    {
      attachFiles: () => Promise<void>;
      attachments: ReadonlyArray<DocumentAttachment>;
      store: DocumentStore;
    }
  >([
    [
      "note-a",
      {
        attachFiles: () => {
          attachACalls += 1;
          return attachA;
        },
        attachments: [],
        store: {} as DocumentStore,
      },
    ],
    [
      "note-b",
      {
        attachFiles: () => Promise.resolve(),
        attachments: [pdfAttachment],
        store: {} as DocumentStore,
      },
    ],
  ]);
  let activeId = "note-a";

  const docSpy = spyOn(Documents, "useDocument").mockImplementation(() => {
    const current = docState.get(activeId);
    if (!current) throw new Error(`Missing test note ${activeId}`);
    return {
      attachFiles: current.attachFiles,
      attachments: current.attachments,
      attachmentStatusBySlotId: {},
      attachmentStorageKeyBySlotId: {},
      canAttach: true,
      canWrite: true,
      ready: true,
      removeAttachment: noop,
      requestRemoteSync: noop,
      setText: noop,
      syncing: false,
      text: activeId,
    } as unknown as ReturnType<typeof Documents.useDocument>;
  });
  const runtimeSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { blobStore: createMemoryBlobStore() },
    state: { domainScope: createDomainScope() },
  } as Runtime.RuntimeSnapshot);
  restorers.push(
    () => docSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );

  function WiredCompactNote({ localId }: { readonly localId: string }) {
    const model = useNoteEditorFields({ localId });
    return <NoteEditorFields {...model} compactLayout />;
  }

  const renderFor = (localId: string) => {
    activeId = localId;
    const store = docState.get(localId)?.store ?? null;
    return (
      <LogProvider>
        <WindowMenuProvider>
          <DocumentContext.Provider value={store}>
            <WiredCompactNote localId={localId} />
          </DocumentContext.Provider>
        </WindowMenuProvider>
      </LogProvider>
    );
  };

  const view = render(renderFor("note-a"));
  const fileInput = view.container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement;
  fireEvent.change(fileInput, {
    target: {
      files: [new File(["hello"], "draft.txt", { type: "text/plain" })],
    },
  });
  // Let the async upload preparation finish and confirm attachFiles(A) is in
  // flight before switching to note B.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(attachACalls).toBe(1);

  // Switch to note B while note A's attach is still pending.
  view.rerender(renderFor("note-b"));
  const toggleB = view.getByRole("button", { name: /Attachments · 1/u });
  expect(toggleB.getAttribute("aria-expanded")).toBe("false");

  // Note A's attach finishes late; note B must stay collapsed.
  await act(async () => {
    resolveAttachA();
    await attachA;
  });
  expect(toggleB.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();
});
