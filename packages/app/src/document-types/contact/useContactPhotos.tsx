import {
  CONTACT_PHOTOS,
  contactDocumentProjectorDefinition,
} from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import {
  photoCollectionSlot,
  removeDocumentPhoto,
} from "@tearleads/app-domain/document-types/shared/documentPhotos";
import { useContext } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import {
  DocumentContext,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import { DocumentAvatar } from "../shared/avatar/DocumentAvatar";
import { DocumentAttachmentSlots } from "../shared/DocumentAttachmentSlots";
import { useAttachmentImageUrls } from "../shared/useAttachmentImageUrls";
import { useDocumentAttachmentSelection } from "../shared/useDocumentAttachmentSelection";
import { useWatchedAttach } from "../shared/useWatchedAttach";

const slots = [photoCollectionSlot(CONTACT_PHOTOS.slotId)];

export function useContactPhotos({
  displayName,
  isEditing,
  localId,
}: {
  displayName: string;
  isEditing: boolean;
  localId: string;
}) {
  const store = useContext(DocumentContext);
  const document = useDocument();
  const { infra } = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const imageUrlBySlotId = useAttachmentImageUrls(
    document.attachments,
    document.attachmentStorageKeyBySlotId,
    infra.blobStore,
  );
  const { attach, attachFailed, reportAttachFailed } = useWatchedAttach(
    localId,
    document.replaceAttachment,
  );
  const onSelectedAttachment = useDocumentAttachmentSelection({
    errorMessage: "Failed to attach contact photo",
    onFailed: reportAttachFailed,
    slots,
    replaceAttachment: attach,
  });
  return {
    avatar: (
      <DocumentAvatar
        definition={contactDocumentProjectorDefinition}
        blobStore={infra.blobStore}
        isEditing={isEditing}
        displayName={displayName}
        imageUrlBySlotId={imageUrlBySlotId}
      />
    ),
    gallery: (
      <DocumentAttachmentSlots
        {...document}
        slots={slots}
        imageUrlBySlotId={imageUrlBySlotId}
        isEditing={isEditing}
        canAttach={
          document.ready && isEditing && document.canWrite && document.canAttach
        }
        onRetryDownload={document.requestRemoteSync}
        onSelectedAttachment={onSelectedAttachment}
        previewNotice={{
          attachFailed,
          blobStore: infra.blobStore,
          engineClient,
        }}
        onClearAttachment={(slotId) => {
          if (store) removeDocumentPhoto(store, CONTACT_PHOTOS, slotId);
        }}
      />
    ),
  };
}
