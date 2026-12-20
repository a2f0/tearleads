import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { LogProvider } from "../../providers/logging/LogProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import * as Documents from "../../stores/documents/DocumentsProvider";
import { ATTACH_FAILED_LABEL } from "../shared/AttachmentPreviewNotice";
import { NoteEditorFields } from "./NoteEditorFields";
import { useNoteEditorFields } from "./useNoteEditorFields";

afterEach(cleanup);

function Note() {
  return (
    <NoteEditorFields
      {...useNoteEditorFields({ containerId: "folder", localId: "note" })}
    />
  );
}

test("a note says that a chosen file was not attached", async () => {
  let attachFiles = (): Promise<void> =>
    Promise.reject(new Error("the file is gone"));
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
  const spies = [
    spyOn(Documents, "useDocument").mockReturnValue(documentValue),
    spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
      infra: { blobStore: createMemoryBlobStore() },
      state: { domainScope: createDomainScope() },
    } as Runtime.RuntimeSnapshot),
  ];
  try {
    const view = render(<Note />, { wrapper: LogProvider });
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
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
});
