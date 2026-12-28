import type { DocumentAttachment } from "@tearleads/client-sdk";
import { type RenderResult, render } from "@testing-library/react";
import { createRef } from "react";
import { NoteEditorFields } from "./NoteEditorFields";

export type NoteEditorFieldsProps = Parameters<typeof NoteEditorFields>[0];

export function noop(): undefined {
  return undefined;
}

export const SAMPLE_IMAGE_ATTACHMENT: DocumentAttachment = {
  byteLength: 1024,
  contentSha256: "1".repeat(64),
  mimeType: "image/png",
  name: "diagram.png",
  slotId: "slot-1",
};

export const SAMPLE_PDF_ATTACHMENT: DocumentAttachment = {
  byteLength: 2048,
  contentSha256: "2".repeat(64),
  mimeType: "application/pdf",
  name: "spec.pdf",
  slotId: "slot-2",
};

export function buildNoteEditorFields(
  overrides: Partial<NoteEditorFieldsProps> = {},
) {
  const props: NoteEditorFieldsProps = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: true,
    dragActive: false,
    fileInputId: "note-file-input",
    fileInputRef: createRef<HTMLInputElement>(),
    handleDownloadAttachment: noop,
    handleDragEnter: noop,
    handleDragLeave: noop,
    handleDragOver: noop,
    handleDrop: noop,
    handleRemoveAttachment: noop,
    handleSelectedFiles: noop,
    imageUrlBySlotId: {},
    ready: true,
    readOnly: false,
    setText: noop,
    syncing: false,
    text: "",
    ...overrides,
  };

  return <NoteEditorFields {...props} />;
}

export function renderNoteEditorFields(
  overrides: Partial<NoteEditorFieldsProps> = {},
): RenderResult {
  return render(buildNoteEditorFields(overrides));
}
