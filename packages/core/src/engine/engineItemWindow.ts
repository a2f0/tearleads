import type {
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
} from "../engine-wasm/engineWasmTypes";

export interface EngineListItemWindowInput {
  /**
   * Of the documents that no folder shows, only those of these organizations
   * are listed, and those of none. If it is empty, it stands for the current
   * organization.
   */
  readonly accessibleOrganizationIds?: ReadonlyArray<string>;
  /** Null lists the documents that no folder shows. */
  readonly containerId: string | null;
  readonly currentOrganizationId?: string | null;
  readonly documentKind?: string;
  /** Leaves out the folders in it. */
  readonly documentsOnly?: boolean;
  /** At most 200 items are listed. */
  readonly limit: number;
  readonly offset: number;
  readonly sort: {
    readonly direction: "asc" | "desc";
    readonly key: "created" | "modified" | "name" | "type";
  };
  /** The system folders of another organization that are shown, by name. */
  readonly visibleForeignNames?: ReadonlyArray<string>;
  readonly visibleSystemSlots?: ReadonlyArray<string>;
}

/** What of an item waits to be sent. */
export interface EngineItemSyncState {
  /** Something was refused, or it waits for the user. */
  readonly blocked: boolean;
  /** The attention category of `refusalCode` (or `server_rejected` on `lastError`). */
  readonly category: string | null;
  readonly hasPendingIntent: boolean;
  /** The error that belongs to the refusal, or one without a reason. */
  readonly lastError: string | null;
  /** The server has no copy yet. */
  readonly localOnly: boolean;
  readonly pendingAttachmentBytes: number;
  readonly pendingAttachmentCount: number;
  readonly pendingUpdateCount: number;
  readonly refusalCode: string | null;
}

export type EngineWindowItem =
  | {
      readonly folder: EngineWasmContainerSummary;
      readonly kind: "folder";
      readonly syncState: EngineItemSyncState;
    }
  | {
      readonly document: EngineWasmDocumentSummary;
      readonly kind: "document";
      readonly syncState: EngineItemSyncState;
    };

export interface EngineListItemWindowResult {
  readonly items: ReadonlyArray<EngineWindowItem>;
  /** How many there are in all. */
  readonly totalCount: number;
}
