import { useContactPhotos } from "../../../document-types/contact/useContactPhotos";
import { DocumentAvatarImage } from "../../../document-types/shared/avatar/DocumentAvatarImage";
import { getViewerRelativeContactLabel } from "../../../stores/contacts/contactLabels";
import type { ContactsStore } from "../../../stores/contacts/contactStore";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import type { ContactEntries } from "../types";

function ContactPhotoHeader(params: {
  displayName: string;
  isEditing: boolean;
  localId: string;
}) {
  const { avatar, gallery } = useContactPhotos(params);
  return (
    <>
      <div className="contacts-detail-header">
        {avatar}
        <h2 className="contacts-detail-name">{params.displayName}</h2>
      </div>
      {gallery}
    </>
  );
}

export function ContactsAvatarSection({
  getContactDocumentStore,
  canEdit,
  currentSigningFingerprint,
  currentUserId,
  entry,
}: {
  getContactDocumentStore: ContactsStore["getContactDocumentStore"];
  canEdit: boolean;
  currentSigningFingerprint: string | null | undefined;
  currentUserId: string | null | undefined;
  entry: ContactEntries[number];
}) {
  const store = getContactDocumentStore(entry.id);
  // Same viewer-relative label as the sidebar row, so an unnamed self contact
  // reads "You" on both sides.
  const displayName = getViewerRelativeContactLabel(
    entry,
    currentSigningFingerprint,
    currentUserId,
  );

  if (store)
    return (
      <DocumentContext.Provider value={store}>
        <ContactPhotoHeader
          displayName={displayName}
          isEditing={canEdit}
          localId={entry.id}
        />
      </DocumentContext.Provider>
    );
  return (
    <div className="contacts-detail-header">
      <DocumentAvatarImage size="large" />
      <h2 className="contacts-detail-name">{displayName}</h2>
    </div>
  );
}
