import type { DocumentAttachment } from "./documentAttachment";

/**
 * The content of a document that a restore writes back: its text, structured
 * fields, rows, and optional attachment inventory.
 */
export interface DocumentRestoreContent {
  readonly attachments?: ReadonlyArray<DocumentAttachment> | undefined;
  readonly rows: ReadonlyArray<{
    readonly fields: Readonly<Record<string, string>>;
    readonly id: string;
  }>;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly text: string;
}
