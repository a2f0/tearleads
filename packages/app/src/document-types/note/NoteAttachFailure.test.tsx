import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type BlobInfo,
  createDomainScope,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import { WindowMenuProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { Notes } from "../../mini-apps/notes/Notes";
import { LogProvider } from "../../providers/logging/LogProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import * as Documents from "../../stores/documents/DocumentsProvider";
import { ATTACH_FAILED_LABEL } from "../shared/AttachmentPreviewNotice";
import { DocumentBlobPickProvider } from "../shared/DocumentBlobPickContext";
import { NoteEditorFields } from "./NoteEditorFields";
import { useNoteEditorFields } from "./useNoteEditorFields";

let attachFiles: () => Promise<void>;
let picked: BlobInfo | null;
const restorers: Array<() => void> = [];

beforeEach(() => {
  attachFiles = () => Promise.resolve();
  picked = null;
  const documentValue = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    attachFiles: () => attachFiles(),
    canAttach: true,
    canWrite: true,
    ready: true,
    removeAttachment: () => undefined,
    requestRemoteSync: () => undefined,
    setText: () => undefined,
    syncing: false,
    text: "",
  } as unknown as ReturnType<typeof Documents.useDocument>;
  const documentSpy = spyOn(Documents, "useDocument").mockReturnValue(
    documentValue,
  );
  const runtimeSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { blobStore: createMemoryBlobStore() },
    state: { domainScope: createDomainScope() },
  } as Runtime.RuntimeSnapshot);
  restorers.push(
    () => documentSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );
});

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

const blobPick = {
  consumeBlobPick: () => {
    const blob = picked;
    picked = null;
    return blob;
  },
  loadPickableBlobCount: async () => 1,
  requestBlobPick: () => undefined,
};

function wrapper({ children }: PropsWithChildren) {
  return (
    <LogProvider>
      <WindowMenuProvider>
        <DocumentBlobPickProvider value={blobPick}>
          {children}
        </DocumentBlobPickProvider>
      </WindowMenuProvider>
    </LogProvider>
  );
}

function ExplorerNote() {
  return (
    <NoteEditorFields
      {...useNoteEditorFields({ containerId: "folder", localId: "note" })}
    />
  );
}

test.each([
  ["Explorer", ExplorerNote],
  ["the Notes app", Notes],
] as const)(
  "a note in %s says that a chosen file was not attached",
  async (_place, Note) => {
    attachFiles = () => Promise.reject(new Error("the file is gone"));
    const view = render(<Note />, { wrapper });
    const choose = () =>
      fireEvent.change(
        view.container.querySelector('input[type="file"]') as Element,
        { target: { files: [new File(["bytes"], "plan.txt")] } },
      );
    expect(view.queryByRole("alert")).toBeNull();

    choose();
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe(ATTACH_FAILED_LABEL);

    attachFiles = () => Promise.resolve();
    choose();
    await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  },
);

test("a note says that a picked blob without a local file was not attached", async () => {
  picked = { name: "gone.txt", storageKey: "gone" } as BlobInfo;
  const view = render(<ExplorerNote />, { wrapper });

  const alert = await view.findByRole("alert");
  expect(alert.textContent).toBe(ATTACH_FAILED_LABEL);
});
