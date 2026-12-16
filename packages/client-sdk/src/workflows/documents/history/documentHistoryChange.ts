import type { DocumentAttachment } from "../../../data/documents/documentAttachment";
import type { StoredDocumentKind } from "../../../data/documents/documentKindTypes";
import type { DocumentRow } from "../../../data/documents/documentRowTypes";

/** The parts of a document that its history can change. */
export interface DocumentHistoryContent {
  readonly attachments: ReadonlyArray<DocumentAttachment>;
  readonly documentKind: StoredDocumentKind;
  readonly rows: ReadonlyArray<DocumentRow>;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly text: string;
}

/**
 * The one region of text that differs between two versions, in UTF-16 units
 * of the newer text. Edits in several places are reported as the single region
 * that spans them.
 */
export interface DocumentHistoryTextChange {
  /** Where the region starts, in both the older and the newer text. */
  readonly start: number;
  /** Length of the region in the newer text. */
  readonly insertedLength: number;
  /** Length of the region it replaced in the older text. */
  readonly removedLength: number;
}

export interface DocumentHistoryRowChange {
  readonly id: string;
  /** Cells whose value was set, changed, or cleared, in key order. */
  readonly fields: ReadonlyArray<string>;
}

/** What one step of history changed, compared with the step before it. */
export interface DocumentHistoryChange {
  readonly attachments: {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
    /** Slots that kept their place but now hold different bytes or a new name. */
    readonly replaced: ReadonlyArray<string>;
  };
  /** Structured fields set, changed, or cleared, in key order. */
  readonly fields: ReadonlyArray<string>;
  readonly kindChanged: boolean;
  readonly rows: {
    readonly added: ReadonlyArray<string>;
    readonly changed: ReadonlyArray<DocumentHistoryRowChange>;
    readonly removed: ReadonlyArray<string>;
  };
  readonly text: DocumentHistoryTextChange | null;
}

/** Whether a step changed anything a reader of the document would see. */
export function isEmptyDocumentHistoryChange(
  change: DocumentHistoryChange,
): boolean {
  return (
    !change.kindChanged &&
    change.text === null &&
    change.fields.length === 0 &&
    change.rows.added.length === 0 &&
    change.rows.changed.length === 0 &&
    change.rows.removed.length === 0 &&
    change.attachments.added.length === 0 &&
    change.attachments.removed.length === 0 &&
    change.attachments.replaced.length === 0
  );
}
