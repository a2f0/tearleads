import { errorMessage } from "../../../../data/shared/errorMessage";
import {
  type BlobByteSourceInput,
  createBlobByteSource,
} from "../../../../workflows/blobs";
import {
  generateAttachmentThumbnails,
  type PendingAttachmentRecord,
} from "../../../../workflows/documents";
import type { DocumentAttachmentUpload } from "../../types";
import type { DocumentStoreState } from "../state";

export interface AttachmentThumbnailBytes {
  readonly bytes: BlobByteSourceInput;
  readonly mimeType: string | null;
  readonly storageKey: string;
}

/**
 * Draws thumbnails for attachments this store just committed, from the bytes
 * it already has in memory. A failure only loses the thumbnail: the
 * attachment stays, and the next backfill draws it.
 */
export async function drawCommittedAttachmentThumbnails(
  state: DocumentStoreState,
  sources: ReadonlyArray<AttachmentThumbnailBytes>,
): Promise<void> {
  const { blobStore, execSql, thumbnails } = state.runtime.infra;
  if (!thumbnails?.renderer || !thumbnails.isEnabled()) return;
  for (const { bytes, mimeType, storageKey } of sources) {
    try {
      await generateAttachmentThumbnails({
        blobStore,
        execSql,
        source: { mimeType, source: createBlobByteSource(bytes), storageKey },
        thumbnails,
      });
    } catch (error) {
      state.runtime.util.log(
        `Thumbnails: could not draw ${storageKey}: ${errorMessage(error)}`,
      );
    }
  }
}

/** Draws thumbnails for files a local attach just staged and committed. */
export function drawStagedAttachmentThumbnails(
  state: DocumentStoreState,
  staged: {
    readonly pendingAttachments: ReadonlyArray<PendingAttachmentRecord>;
  },
  files: ReadonlyArray<DocumentAttachmentUpload>,
): Promise<void> {
  return drawCommittedAttachmentThumbnails(
    state,
    staged.pendingAttachments.flatMap(({ mimeType, storageKey }, index) => {
      const file = files[index];
      return file ? [{ bytes: file.bytes, mimeType, storageKey }] : [];
    }),
  );
}
