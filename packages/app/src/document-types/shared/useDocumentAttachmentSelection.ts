import {
  type DocumentAttachmentSlot,
  type DocumentAttachmentUpload,
  readBlobDocumentAttachmentUpload,
  readDocumentAttachmentUpload,
  resolveAttachmentUploadSlot,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useLog } from "../../providers/logging/LogProvider";

export function useDocumentAttachmentSelection(params: {
  errorMessage: string;
  onFailed: () => void;
  slots?: ReadonlyArray<DocumentAttachmentSlot>;
  replaceAttachment: (
    slotId: string,
    attachment: DocumentAttachmentUpload,
  ) => void | Promise<void>;
}) {
  const { errorMessage, onFailed, replaceAttachment, slots } = params;
  const { logError } = useLog();

  return useCallback(
    async (slotId: string, fileList: FileList | null) => {
      try {
        if (!fileList || fileList.length === 0) {
          return;
        }

        const multiple = slots?.some(
          (slot) => slot.slotId === slotId && slot.multiple,
        );
        for (const file of Array.from(fileList).slice(
          0,
          multiple ? undefined : 1,
        )) {
          await replaceAttachment(
            resolveAttachmentUploadSlot(slotId, slots ?? []),
            await readDocumentAttachmentUpload(file),
          );
        }
      } catch (error) {
        logError(errorMessage, error);
        onFailed();
      }
    },
    [errorMessage, logError, onFailed, replaceAttachment, slots],
  );
}

export function useDocumentBlobAttachmentSelection(params: {
  blobStore: BlobStore;
  errorMessage: string;
  onFailed: () => void;
  replaceAttachment: (
    slotId: string,
    attachment: DocumentAttachmentUpload,
  ) => void | Promise<void>;
}) {
  const { blobStore, errorMessage, onFailed, replaceAttachment } = params;
  const { logError } = useLog();

  return useCallback(
    async (slotId: string, blob: BlobInfo) => {
      try {
        await replaceAttachment(
          slotId,
          await readBlobDocumentAttachmentUpload({ blob, blobStore }),
        );
      } catch (error) {
        logError(errorMessage, error);
        onFailed();
      }
    },
    [blobStore, errorMessage, logError, onFailed, replaceAttachment],
  );
}
