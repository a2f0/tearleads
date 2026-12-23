import {
  versionVectorCounters,
  versionVectorsEqual,
} from "@tearleads/app-domain/utils/versionVector";
import { writerByPeerId } from "@tearleads/client-sdk";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { useCallback, useMemo } from "react";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import {
  type AttributionReadRequest,
  currentAttributionResult,
  heldAttributionResult,
} from "./attributionReadMachine";
import { useDocument } from "./DocumentsProvider";
import { completeVersionOf } from "./serverCopy";
import {
  type AttributionReadInput,
  useAttributionRead,
} from "./useAttributionRead";

type AttributionSegments = DocumentEditAttributionResponse["segments"];

// A stable empty set so the "no attribution" case does not churn a reader's
// memos on every render.
const NO_SEGMENTS: AttributionSegments = [];

/**
 * Who wrote a row or a cell, as far as signatures show it.
 *
 * - `proven`: the server-verified signed uploader, which is not proof of the
 *   original authorship; or the reader, while the server has no copy of the
 *   document and the row names them.
 * - `unknown`: not known yet. The signatures are not read (offline, signed out,
 *   loading, truncated), or changes are still on their way to or from the server.
 * - `unproven`: the server has the whole document and its signatures were read
 *   for this version, but the peer has none, or has those of several identities.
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

/**
 * What a read of the signatures found.
 *
 * - `version`: every signature of that version of the document. A signature
 *   does not change once the server has it, so this answer stands for good, and
 *   a peer that has none in it has none.
 * - `early`: what the server had while changes were on their way. It proves the
 *   signatures that it has and says nothing of those that it lacks.
 */
export type AttributionAnswer =
  | {
      readonly kind: "version";
      readonly segments: AttributionSegments;
      readonly version: string;
    }
  | { readonly kind: "early"; readonly segments: AttributionSegments };

// A truncated interval list can drop some of a peer's segments, which would let
// writerByPeerId resolve a peer that actually spans conflicting identities to a
// single (wrong) writer — the SDK's own attribution consumers refuse truncated
// data for exactly this reason. Null when there is no complete response.
//
// The server can be ahead of `version`. What it has beyond that is not part of
// the answer: it may be an update that this device has yet to judge void.
export function selectAttributionAnswer(
  response: DocumentEditAttributionResponse | null,
  version: string | null,
): AttributionAnswer | null {
  if (!response || response.truncated) {
    return null;
  }
  const { segments } = response;
  if (version === null) return { kind: "early", segments };
  const counters = versionVectorCounters(version);
  return {
    kind: "version",
    segments: segments.filter(
      ({ peerId, startCounter }) => startCounter < (counters.get(peerId) ?? 0),
    ),
    version,
  };
}

// Build the peer -> writer resolver from an answer, or null when none is read.
// Pure, so the resolution rules are testable without the SDK context: a peer
// whose ops span conflicting identities maps to null in `writerByPeerId`, and an
// unknown peer is absent from the map. Neither is proven, nor is a null peer (a
// row Loro never recorded an editor for). That is a finding only of the answer
// for `version`, at which the server copy is complete, and of none while that is
// null: changes are on their way.
export function createRowWriterResolver(
  answer: AttributionAnswer | null,
  version: string | null,
): RowWriterResolver {
  if (answer === null) {
    return () => UNKNOWN_WRITER;
  }
  const writerByPeer = writerByPeerId(answer.segments);
  const withoutWriter =
    answer.kind === "version" &&
    version !== null &&
    versionVectorsEqual(answer.version, version)
      ? UNPROVEN_WRITER
      : UNKNOWN_WRITER;
  return (peer) => {
    const writer = peer === null ? null : writerByPeer.get(peer);
    return writer
      ? { status: "proven", userId: writer.writerUserId }
      : withoutWriter;
  };
}

// The server has no signatures for a document that it does not have, and this
// account signs all of it when it is sent. Until then a row that names this
// account counts as its own, also if another writer put the name there before a
// remote reset. Any other name, and a row written signed out (""), stays unknown.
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
  const { currentAuthorId, serverCopy } = useDocument();
  return useRowWritersForDocument({ currentAuthorId, enabled, serverCopy });
}

// The open document's complete edit-attribution segments, for callers that
// resolve an exact (peer, counter) operation rather than a peer-level summary.
// Exact operation intervals are immutable, so settled segments can be held
// while those of a new version are read without misattributing reused peer ids,
// while document/session switches and unavailable/failed refreshes clear
// fail-closed.
export function useDocumentAttributionSegments(
  enabled: boolean,
): AttributionSegments {
  const { serverCopy } = useDocument();
  const { request, state } = useAttributionAnswer({ enabled, serverCopy });
  return heldAttributionResult(state, request)?.segments ?? NO_SEGMENTS;
}

// Contacts and other hosts can request attribution without a DocumentProvider.
// Both entry points share the same policy and exact request-scope lifetime.
// Because `writerByPeerId` can flip a peer from one writer to null once newly
// synced ops reveal a second signing identity on that peer, peer-level row
// writers stay fail-closed (`currentAttributionResult`) while the answer for a
// new version is in flight.
export function useRowWritersForDocument({
  currentAuthorId,
  enabled,
  serverCopy,
}: AttributionReadInput & {
  readonly currentAuthorId: string | null;
}): RowWriterResolver {
  const { request, state } = useAttributionAnswer({ enabled, serverCopy });
  const answer = currentAttributionResult(state, request);
  const unsent = serverCopy.status === "none";
  const version = completeVersionOf(serverCopy);
  return useMemo(
    () =>
      unsent
        ? createUnsentRowWriterResolver(currentAuthorId)
        : createRowWriterResolver(answer, version),
    [answer, currentAuthorId, unsent, version],
  );
}

function useAttributionAnswer(input: AttributionReadInput) {
  const { containerContents } = useTearleads();
  const load = useCallback(
    async ({ documentId, version }: AttributionReadRequest) => {
      const response = await containerContents
        .loadDocumentEditAttribution(documentId)
        .catch(() => null);
      return selectAttributionAnswer(
        response?.documentId === documentId ? response : null,
        version,
      );
    },
    [containerContents],
  );
  return useAttributionRead(input, load);
}
