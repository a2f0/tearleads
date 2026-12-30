import type { DocumentFieldValidationIssue } from "../../../data/documents/documentKindTypes";
import type { DocumentRawHistoryUnavailableError } from "../syncPlan/documentRawHistoryError";
import type {
  DocumentHistoryChange,
  DocumentHistoryContent,
} from "./documentHistoryChange";

export { DocumentRawHistoryUnavailableError } from "../syncPlan/documentRawHistoryError";
export type {
  DocumentHistoryChange,
  DocumentHistoryContent,
} from "./documentHistoryChange";

export interface DocumentHistoryStop {
  readonly index: number;
  readonly peerId: string;
  readonly startCounter: number;
  readonly endCounter: number;
  readonly committedAt: number | null;
}

export interface DocumentHistoryView extends DocumentHistoryContent {
  readonly fieldValidationIssues: ReadonlyArray<DocumentFieldValidationIssue>;
  readonly title: string;
}

export interface DocumentHistoryVersionEntry {
  readonly counter: number;
  readonly peerId: string;
}

export type DocumentHistoryVersion = ReadonlyArray<DocumentHistoryVersionEntry>;

export interface DocumentFoundingUpdate {
  readonly content: DocumentHistoryView;
  readonly seedTag: string | undefined;
  readonly writerUserId: string;
}

export interface DocumentHistory {
  readonly stops: ReadonlyArray<DocumentHistoryStop>;
  changeAt(index: number): DocumentHistoryChange;
  close(): void;
  versionAt(index: number): DocumentHistoryVersion;
  viewAt(index: number): DocumentHistoryView;
}

export interface DocumentHistoryVerifiedRange {
  readonly authorityKind: "authored" | "relayed" | "direct";
  readonly authorDeviceId?: string;
  readonly authorKeyFingerprint?: string;
  readonly authorUserId?: string;
  readonly createdAt: string;
  readonly endCounter: number;
  readonly peerId: string;
  readonly signedAt: string;
  readonly startCounter: number;
  readonly updateId: string;
  readonly writerDeviceId?: string;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

export interface DocumentHistoryVerificationProgress {
  readonly updatesRead: number;
  readonly updatesTotal: number;
}

export type DocumentHistoryVerificationUnavailable =
  | {
      readonly reason:
        | "interrupted"
        | "not_synced"
        | "offline"
        | "rejected"
        | "too_large"
        | "unsettled";
      readonly status: "unavailable";
    }
  | {
      readonly contentKeyEpoch: number;
      readonly error: DocumentRawHistoryUnavailableError;
      readonly reason: "epoch_key_unreachable";
      readonly status: "unavailable";
    };

export interface DocumentHistoryVerificationOptions {
  readonly onProgress?:
    | ((progress: DocumentHistoryVerificationProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DocumentHistoryVerificationReport {
  readonly localVersion: DocumentHistoryVersion;
  readonly ranges: ReadonlyArray<DocumentHistoryVerifiedRange>;
  readonly serverAhead: boolean;
  readonly voidUpdateCount: number;
}

export type DocumentHistoryVerification =
  | (DocumentHistoryVerificationReport & { readonly status: "verified" })
  | (DocumentHistoryVerificationReport & {
      readonly signed: DocumentHistory;
      readonly status: "mismatch";
    })
  | DocumentHistoryVerificationUnavailable;
