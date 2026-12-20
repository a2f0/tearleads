import { afterEach, expect, test } from "bun:test";
import {
  type DocumentAttachmentUpload,
  expandAttachmentSlots,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import { toolDocumentProjectorDefinition } from "@tearleads/app-domain/document-types/tool/toolDocumentDefinition";
import { type BlobInfo, createMemoryBlobStore } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { LogProvider } from "../../providers/logging/LogProvider";
import {
  useDocumentAttachmentSelection,
  useDocumentBlobAttachmentSelection,
} from "./useDocumentAttachmentSelection";

afterEach(cleanup);

const wrapper = ({ children }: PropsWithChildren) => (
  <LogProvider>{children}</LogProvider>
);
const photos = [
  new File(["first"], "first.jpg", { type: "image/jpeg" }),
  new File(["second"], "second.jpg", { type: "image/jpeg" }),
] as unknown as FileList;

test("multi-file selection appends independent images and replacing one keeps its slot", async () => {
  const writes: Array<{ slotId: string; upload: DocumentAttachmentUpload }> =
    [];
  const { result } = renderHook(
    () =>
      useDocumentAttachmentSelection({
        errorMessage: "photo failed",
        onFailed: () => undefined,
        slots: toolDocumentProjectorDefinition.slots,
        replaceAttachment: async (slotId, upload) => {
          writes.push({ slotId, upload });
        },
      }),
    { wrapper },
  );
  await act(() => result.current("equipment-photos", photos));
  expect(writes.map((write) => write.upload.name)).toEqual([
    "first.jpg",
    "second.jpg",
  ]);
  expect(new Set(writes.map((write) => write.slotId)).size).toBe(2);
  for (const write of writes)
    expect(write.slotId).toStartWith("equipment-photos:");
  const firstSlot = writes[0]?.slotId ?? "missing";
  await act(() => result.current(firstSlot, photos));
  expect(writes).toHaveLength(3);
  expect(writes[2]?.slotId).toBe(firstSlot);
});

test("single-image receipts still replace and consume just one selected file", async () => {
  const slots: string[] = [];
  const { result } = renderHook(
    () =>
      useDocumentAttachmentSelection({
        errorMessage: "receipt failed",
        onFailed: () => undefined,
        slots: toolDocumentProjectorDefinition.slots,
        replaceAttachment: async (slotId) => {
          slots.push(slotId);
        },
      }),
    { wrapper },
  );
  await act(() => result.current("receipt-image", photos));
  expect(slots).toEqual(["receipt-image"]);
});

test("an existing photo replaces in place while the collection slot appends", async () => {
  const writes: string[] = [];
  const slots = expandAttachmentSlots(
    toolDocumentProjectorDefinition.slots,
    [
      {
        slotId: "equipment-photos:existing",
        name: "original.jpg",
        contentSha256: "old-photo",
        byteLength: 3,
        mimeType: "image/jpeg",
      },
    ],
    { canAttach: true, isEditing: true },
  );
  expect(slots.map((slot) => slot.slotId)).toEqual([
    "equipment-photos:existing",
    "equipment-photos",
    "receipt-image",
  ]);
  const { result } = renderHook(
    () =>
      useDocumentAttachmentSelection({
        errorMessage: "photo failed",
        onFailed: () => undefined,
        slots,
        replaceAttachment: async (slotId) => {
          writes.push(slotId);
        },
      }),
    { wrapper },
  );
  await act(() => result.current("equipment-photos:existing", photos));
  expect(writes).toEqual(["equipment-photos:existing"]);
  await act(() => result.current("equipment-photos", photos));
  expect(writes).toHaveLength(3);
  expect(new Set(writes).size).toBe(3);
  for (const slotId of writes.slice(1))
    expect(slotId).toMatch(/^equipment-photos:[0-9a-f-]{36}$/);
});

test("a picked blob that cannot be read is reported and leaves no unhandled error", async () => {
  let failures = 0;
  const blobStore = createMemoryBlobStore();
  const { result } = renderHook(
    () =>
      useDocumentBlobAttachmentSelection({
        blobStore,
        errorMessage: "photo failed",
        onFailed: () => {
          failures += 1;
        },
        replaceAttachment: () => undefined,
      }),
    { wrapper },
  );
  const gone = { name: "gone.jpg", storageKey: "gone" } as BlobInfo;
  await act(() => result.current("equipment-photos", gone));
  expect(failures).toBe(1);
});
