import type { DocumentRowSummary } from "./documentRowTypes";

export interface DocumentSearchAttachmentSummary {
  readonly mimeType: string | null;
  readonly name: string;
}

export interface DocumentSearchProjectionInput {
  readonly attachments: ReadonlyArray<DocumentSearchAttachmentSummary>;
  readonly documentKind: string;
  readonly rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  readonly structuredFields: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly title: string;
}

export interface DocumentSearchContentProjection {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly structuredText: string;
  readonly title: string;
}
