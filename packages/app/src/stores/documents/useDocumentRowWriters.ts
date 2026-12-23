import { type DocumentRow, writerByPeerId } from "@tearleads/client-sdk";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { useCallback, useMemo } from "react";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import {
  type AttributionReadRequest,
  currentAttributionResult,
  heldAttributionResult,
} from "./attributionReadMachine";
import { useDocument } from "./DocumentsProvider";
import { peersOfRows } from "./rowPeers";
import { isSyncing, type ServerCopy } from "./serverCopy";
import {
  useAttributionRead,
  useAttributionRequest,
} from "./useAttributionRead";

type AttributionSegments = DocumentEditAttributionResponse["segments"];

// A stable empty set so the "no attribution" case does not churn a reader's
// memos on every render.
const NO_SEGMENTS: AttributionSegments = [];

/**
 * Who wrote a row or a cell, as far as signatures show it.
 *
 * - `proven`: the server-verified signed uploader, which is not proof of the
 *   original authorship; or the reader, in a document that was never sent.
 * - `unknown`: not known yet. The signatures are not read (offline, signed out,
 *   loading, truncated), or changes are still on their way to or from the server.
 * - `unproven`: the server has the whole document and all signatures were read
 *   after that, but the peer has none, or has those of several identities.
 */
export type RowWriter =
  | { readonly status: "proven"; readonly userId: string }
  | { readonly status: "unknown" }
  | { readonly status: "unproven" };

const UNKNOWN_WRITER: RowWriter = { status: "unknown" };
const UNPROVEN_WRITER: RowWriter = { status: "unproven" };

// Resolves a row's Loro peer id to its writer. `claimedUserId` is the writer
// that the row itself names. Any writer of the document can set it, so it counts
// only as `createUnsentRowWriterResolver` says.
export type RowWriterResolver = (
  peer: string | null,
  claimedUserId?: string,
) => RowWriter;

// A truncated interval list can drop some of a peer's segments, which would let
// writerByPeerId resolve a peer that actually spans conflicting identities to a
// single (wrong) writer — the SDK's own attribution consumers refuse truncated
// data for exactly this reason. Null when there is no complete response.
export function selectAttributionSegments(
  response: DocumentEditAttributionResponse | null,
): AttributionSegments | null {
  if (!response || response.truncated) {
    return null;
  }
  return response.segments;
}

// Build the peer -> writer resolver from a complete set of attribution segments,
// or null when none is read. Pure, so the resolution rules are testable without
// the SDK context: a peer whose ops span conflicting identities maps to null in
// `writerByPeerId`, and an unknown peer is absent from the map. Neither is
// proven, nor is a null peer (a row Loro never recorded an editor for). That is
// a finding only for the `coveredPeers` of the read, and for none while they are
// null: the server copy is not complete.
export function createRowWriterResolver(
  segments: AttributionSegments | null,
  coveredPeers: ReadonlySet<string> | null,
): RowWriterResolver {
  if (segments === null) {
    return () => UNKNOWN_WRITER;
  }
  const writerByPeer = writerByPeerId(segments);
  return (peer) => {
    const writer = peer === null ? null : writerByPeer.get(peer);
    if (writer) return { status: "proven", userId: writer.writerUserId };
    return coveredPeers !== null && (peer === null || coveredPeers.has(peer))
      ? UNPROVEN_WRITER
      : UNKNOWN_WRITER;
  };
}

// The server has no signatures for a document that it does not have, and this
// account signs all of it when it is sent. Until then a row that names this
// account is its own. Any other name, and a row written signed out (""), stays
// unknown.
export function createUnsentRowWriterResolver(
  currentAuthorId: string | null,
): RowWriterResolver {
  return (_peer, claimedUserId) =>
    claimedUserId && claimedUserId === currentAuthorId
      ? { status: "proven", userId: claimedUserId }
      : UNKNOWN_WRITER;
}

// Fetch the open document's edit-attribution segments (reusing the existing
// attribution request — no new endpoint) and expose a peer -> verified-writer
// resolver. `enabled` lets a caller skip the fetch when the result is unused.
export function useDocumentRowWriters(enabled: boolean): RowWriterResolver {
  const { currentAuthorId, rows, serverCopy } = useDocument();
  return useRowWritersForDocument({
    currentAuthorId,
    enabled,
    rows,
    serverCopy,
  });
}

// The open document's complete edit-attribution segments, for callers that
// resolve an exact (peer, counter) operation rather than a peer-level summary.
// Exact operation intervals are immutable, so settled segments can be held
// across same-scope post-sync refreshes without misattributing reused peer ids,
// while document/session switches and unavailable/failed refreshes clear
// fail-closed.
export function useDocumentAttributionSegments(
  enabled: boolean,
): AttributionSegments {
  const { documentId, syncing } = useDocument();
  return (
    useAttributionSegmentsForDocument({
      documentId,
      enabled,
      holdAcrossRefresh: true,
      syncing,
    }).segments ?? NO_SEGMENTS
  );
}

// Contacts and other hosts can request attribution without a DocumentProvider.
// Both entry points share the same policy and exact request-scope lifetime.
// Because `writerByPeerId` can flip a peer from one writer to null once newly
// synced ops reveal a second signing identity on that peer, peer-level row
// writers stay fail-closed (`currentAttributionResult`) while a post-sync
// refresh is in flight.
export function useRowWritersForDocument({
  currentAuthorId,
  enabled,
  rows,
  serverCopy,
}: {
  currentAuthorId: string | null;
  enabled: boolean;
  rows: ReadonlyArray<DocumentRow>;
  serverCopy: ServerCopy;
}): RowWriterResolver {
  const { status } = serverCopy;
  const peers = useMemo(() => peersOfRows(rows), [rows]);
  const { readAgain, request, segments } = useAttributionSegmentsForDocument({
    coveredPeers: status === "complete" ? peers : undefined,
    documentId: status === "none" ? null : serverCopy.documentId,
    enabled,
    holdAcrossRefresh: false,
    syncing: isSyncing(serverCopy),
  });
  const coveredPeers =
    status === "complete" && request !== null ? request.coveredPeers : null;
  const resolve = useMemo(
    () =>
      status === "none"
        ? createUnsentRowWriterResolver(currentAuthorId)
        : createRowWriterResolver(segments, coveredPeers),
    [coveredPeers, currentAuthorId, segments, status],
  );
  // The document is sent, but its signatures were read before, or before a row
  // came. After an ordinary sync they have every peer already. If one is
  // missing, only another read can tell whether it has none.
  if (
    coveredPeers !== null &&
    segments !== null &&
    [...peers].some((peer) => resolve(peer).status === "unknown")
  ) {
    readAgain();
  }
  return resolve;
}

// Reads with the same key share an answer that is under way, and the server may
// have given it before the later one was asked for. So a read shares only with
// one that covers the same peers, whose signatures the server had by then too.
function requestKeyOf({ coveredPeers }: AttributionReadRequest): string {
  return [...coveredPeers].sort().join(" ");
}

function useAttributionSegmentsForDocument(input: {
  coveredPeers?: ReadonlySet<string> | undefined;
  documentId: string | null;
  syncing: boolean;
  enabled: boolean;
  holdAcrossRefresh: boolean;
}) {
  const { containerContents } = useTearleads();
  const { holdAcrossRefresh } = input;
  const { readAgain, request } = useAttributionRequest(input);
  const load = useCallback(
    async (request: AttributionReadRequest) => {
      const { documentId } = request;
      const response = await containerContents
        .loadDocumentEditAttribution(documentId, requestKeyOf(request))
        .catch(() => null);
      const segments = selectAttributionSegments(
        response?.documentId === documentId ? response : null,
      );
      // Settle a failed refresh of held segments to NO_SEGMENTS, so that it
      // clears prior attribution fail-closed and later refreshes cannot
      // resurrect it.
      return segments ?? (holdAcrossRefresh ? NO_SEGMENTS : null);
    },
    [containerContents, holdAcrossRefresh],
  );
  const state = useAttributionRead(request, load);
  return {
    readAgain,
    request,
    segments: holdAcrossRefresh
      ? heldAttributionResult(state, request)
      : currentAttributionResult(state, request),
  };
}
