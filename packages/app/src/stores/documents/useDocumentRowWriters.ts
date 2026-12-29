import { versionVectorsEqual } from "@tearleads/app-domain/utils/versionVector";
import type {
  DocumentPeerWriterAttribution,
  DocumentVerifiedAttributionSpan,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import { useDocument } from "./DocumentsProvider";
import { completeVersionOf, type ServerCopy } from "./serverCopy";
import { useDocumentSessionEngineSlice } from "./useDocumentSessionEngineSlice";

export type DocumentPeerWriters = Readonly<
  Record<string, DocumentPeerWriterAttribution>
>;

/**
 * Who wrote a row or a cell, as far as local-first verified signatures show it.
 *
 * - `proven`: the earliest accepted verified signed uploader (from Rust's
 *   SQLite `document_verified_attribution` ledger), or this signed-in device's
 *   uncommitted local edit.
 * - `unknown`: not known yet (the Rust slice has not settled, or changes are
 *   still syncing to or from the server).
 * - `unproven`: the local copy is synced with the server and its local verified
 *   ledger was read, but the peer has no unambiguous verified signer.
 */
export type RowWriter =
  | { readonly status: "proven"; readonly userId: string }
  | { readonly status: "unknown" }
  | { readonly status: "unproven" };

const UNKNOWN_WRITER: RowWriter = { status: "unknown" };
const UNPROVEN_WRITER: RowWriter = { status: "unproven" };
const NO_SPANS: ReadonlyArray<DocumentVerifiedAttributionSpan> = [];

/** Resolves a row's Loro peer id to its verified writer. */
export type RowWriterResolver = (
  peer: string | null,
  claimedUserId?: string,
) => RowWriter;

function sameVersionVector(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (left == null || right == null) return false;
  try {
    return versionVectorsEqual(left, right);
  } catch {
    return false;
  }
}

/**
 * Builds a peer -> writer resolver from Rust's canonical `peerWriters` map
 * (computed from `document_verified_attribution` + own-peer `local_uncommitted`
 * spans). A peer whose ops span conflicting signing identities is omitted by
 * Rust `writer_by_peer_id` and stays fail-closed (`unproven` when synced,
 * `unknown` while syncing). Peers listed in `baselinePeers` come from a
 * pre-v36 upgraded document baseline and stay `unknown` rather than falsely
 * showing `unproven`.
 */
export function createRowWriterResolver(
  peerWriters: DocumentPeerWriters | null,
  isComplete: boolean,
  baselinePeers?: ReadonlySet<string> | null,
): RowWriterResolver {
  if (peerWriters === null) {
    return () => UNKNOWN_WRITER;
  }
  const withoutWriter = isComplete ? UNPROVEN_WRITER : UNKNOWN_WRITER;
  return (peer) => {
    const writer = peer !== null ? peerWriters[peer] : undefined;
    if (writer) {
      return { status: "proven", userId: writer.writerUserId };
    }
    if (peer !== null && baselinePeers?.has(peer)) {
      return UNKNOWN_WRITER;
    }
    return withoutWriter;
  };
}

/**
 * For an unsent local document (`serverCopy.status === "none"`), prefer Rust's
 * `local_uncommitted` peer attribution when available, and otherwise credit
 * rows naming the active signed-in author while keeping all others unknown.
 */
export function createUnsentRowWriterResolver(
  currentAuthorId: string | null,
  peerWriters?: DocumentPeerWriters | null,
): RowWriterResolver {
  return (peer, claimedUserId) => {
    const writer = peer !== null ? peerWriters?.[peer] : undefined;
    if (writer) {
      return { status: "proven", userId: writer.writerUserId };
    }
    return claimedUserId && claimedUserId === currentAuthorId
      ? { status: "proven", userId: claimedUserId }
      : UNKNOWN_WRITER;
  };
}

function useResolvedAttributionSlice(
  enabled: boolean,
  localId: string | null,
  providedSlice?: EngineSliceView<"document-session"> | null,
): EngineSliceView<"document-session"> | null {
  const needsFallback = enabled && providedSlice === undefined;
  const fallbackSlice = useDocumentSessionEngineSlice(
    needsFallback ? localId : null,
    { enabled: needsFallback },
  );
  return providedSlice ?? fallbackSlice;
}

/**
 * Reads the open document's peer -> verified-writer resolver directly from the
 * SQLite-backed Rust `"document-session"` ViewModel slice (zero HTTP calls;
 * works offline and updates automatically on local edits, pulls, and push-acks).
 */
export function useDocumentRowWriters(enabled: boolean): RowWriterResolver {
  const { currentAuthorId, engineSlice, localId, serverCopy } = useDocument();
  return useRowWritersForDocument({
    currentAuthorId,
    enabled,
    ...(engineSlice !== null ? { engineSlice } : {}),
    localId,
    serverCopy,
  });
}

/**
 * Reads the open document's verified attribution spans (plus own-peer
 * `local_uncommitted` spans) from the Rust `"document-session"` slice. Returns
 * `null` while the slice is loading, or a settled array once ready, errored,
 * disabled, or without an engine.
 */
export function useDocumentAttributionSpans(
  enabled: boolean,
): ReadonlyArray<DocumentVerifiedAttributionSpan> | null {
  const { engineSlice, localId } = useDocument();
  const slice = useResolvedAttributionSlice(
    enabled,
    localId,
    engineSlice ?? undefined,
  );
  if (!enabled || slice === null || slice.status === "error") {
    return NO_SPANS;
  }
  if (slice.status !== "ready") return null;
  return slice.state.attributionSpans;
}

/**
 * Contacts and other hosts can resolve verified row writers without mounting a
 * `DocumentsProvider`, subscribing directly to the Rust `"document-session"`
 * slice for `localId`.
 */
export function useRowWritersForDocument({
  currentAuthorId,
  enabled,
  engineSlice,
  localId,
  serverCopy,
}: {
  readonly currentAuthorId: string | null;
  readonly enabled: boolean;
  readonly engineSlice?: EngineSliceView<"document-session"> | null;
  readonly localId: string | null;
  readonly serverCopy: ServerCopy;
}): RowWriterResolver {
  const slice = useResolvedAttributionSlice(enabled, localId, engineSlice);
  const unsent = serverCopy.status === "none";
  const completeVersion = completeVersionOf(serverCopy);
  const sliceReady = enabled && slice?.status === "ready";
  const sliceVersion = sliceReady
    ? (slice.state.document?.versionVector ?? null)
    : null;
  const isComplete =
    completeVersion !== null &&
    sameVersionVector(sliceVersion, completeVersion);
  const sliceStaleForComplete = completeVersion !== null && !isComplete;
  const peerWriters =
    sliceReady && !sliceStaleForComplete ? slice.state.peerWriters : null;
  const baselinePeers = useMemo(
    () =>
      sliceReady &&
      !sliceStaleForComplete &&
      slice.state.attributionBaselinePeers.length > 0
        ? new Set(slice.state.attributionBaselinePeers)
        : null,
    [slice, sliceReady, sliceStaleForComplete],
  );
  return useMemo(
    () =>
      !enabled
        ? () => UNKNOWN_WRITER
        : unsent
          ? createUnsentRowWriterResolver(currentAuthorId, peerWriters)
          : createRowWriterResolver(peerWriters, isComplete, baselinePeers),
    [baselinePeers, currentAuthorId, enabled, isComplete, peerWriters, unsent],
  );
}
