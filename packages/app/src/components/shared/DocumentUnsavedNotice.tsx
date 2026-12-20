import type { DocumentSnapshot } from "@tearleads/client-sdk";
import { MiniAppStatus } from "../mini-app/controls/MiniAppStatus";
import "./DocumentRelinkedNotice.css";

type UnsavedReason = NonNullable<DocumentSnapshot["unsaved"]>;

export const DOCUMENT_UNSAVED_LABELS: Readonly<Record<UnsavedReason, string>> =
  {
    deleted:
      "This document was deleted, so your last changes are not saved. Copy them if you need them.",
    "read-only":
      "You can no longer edit this document, so your last changes are not saved. Copy them if you need them.",
    refused:
      "Your last changes are not saved. They stay here so that you can copy them. Your next change tries to save them again.",
  };

/** Shown while a document view holds changes that could not be stored. */
export function DocumentUnsavedNotice(params: { reason: UnsavedReason }) {
  return (
    <div className="document-relinked-notice">
      <MiniAppStatus role="alert">
        {DOCUMENT_UNSAVED_LABELS[params.reason]}
      </MiniAppStatus>
    </div>
  );
}
