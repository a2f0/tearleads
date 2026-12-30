import { DocumentPeerVerdictKind } from "@tearleads/core";
import type { DocumentPeerFrontier } from "@tearleads/validators/response";
import { documentKeyingClient } from "../core/documentKeyingClient";

/** Canonical owner identity persisted in `document_peer_owners`. */
export interface DocumentPeerOwner {
  readonly deviceId: string;
  readonly keyFingerprint: string;
  readonly userId: string;
}

/** A peer's committed frontier (exclusive) and canonical owner. */
export interface CommittedDocumentPeer {
  readonly committedEndCounter: number;
  readonly owner: DocumentPeerOwner | null;
}

/** One op an update depends on: its peer, and one past its counter. */
export interface DocumentPeerDependency {
  readonly endCounter: number;
  readonly peerId: string;
}

/** One span an update writes: its peer, and one past its last counter. */
export interface DocumentPeerSpan {
  readonly endCounter: number;
  readonly peerId: string;
}

/** What one update of a request names: its dependencies, then its spans. */
export interface DocumentUpdatePeers {
  readonly dependencies: readonly DocumentPeerDependency[];
  readonly spans: readonly DocumentPeerSpan[];
}

/** Why a request is refused, with the peers to name and their frontiers. */
export type DocumentPeerRefusal =
  | {
      readonly kind: "peer_owned";
      readonly peerFrontiers: readonly DocumentPeerFrontier[];
      readonly writerOwner: DocumentPeerOwner;
    }
  | {
      readonly kind: "dependency_uncommitted";
      readonly peerFrontiers: readonly DocumentPeerFrontier[];
      readonly writerOwner: DocumentPeerOwner;
    };

/** An accepted request names the unowned peers it claims for its writer. */
export type DocumentPeerVerdict =
  | {
      readonly claimedPeerIds: readonly string[];
      readonly kind: "accepted";
      readonly writerOwner: DocumentPeerOwner;
    }
  | DocumentPeerRefusal;

function toCounterBigInt(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a safe non-negative integer`);
  }
  return BigInt(value);
}

/**
 * The server's rule for the peers a document write names, backed by
 * `tearleads-core` (`DocumentKeyingService/JudgeDocumentPeerSpans`).
 *
 * Walks the updates in request order. Each update's dependencies must lie
 * within the frontier the walk has reached: committed, or written by an
 * earlier update of the request. Then each of its spans: one ending at or
 * below the frontier re-asserts committed counters, which any writer may do;
 * one ending past it claims an unowned peer for the writer's signing device,
 * extends a peer owned by that exact `(userId, deviceId, keyFingerprint)`
 * triple, or is refused when another user, sibling device, or signing key owns
 * the peer. The frontier rises as the walk goes, so a request may chain
 * updates on one peer. Refused peers report the frontier committed before the
 * request, which rolls back; a peer another device owns outranks an
 * uncommitted dependency.
 */
export function judgeDocumentPeerSpans(input: {
  readonly claimAsUserRecovery?: boolean;
  readonly committedPeers: ReadonlyMap<string, CommittedDocumentPeer>;
  readonly updates: readonly DocumentUpdatePeers[];
  readonly writerDeviceName: string;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}): DocumentPeerVerdict {
  const response = documentKeyingClient.judgeDocumentPeerSpans({
    claimAsUserRecovery: input.claimAsUserRecovery ?? false,
    committedPeers: [...input.committedPeers.entries()].map(
      ([peerId, peer]) => ({
        committedEndCounter: toCounterBigInt(
          peer.committedEndCounter,
          "committedEndCounter",
        ),
        ...(peer.owner
          ? {
              owner: {
                deviceId: peer.owner.deviceId,
                keyFingerprint: peer.owner.keyFingerprint,
                userId: peer.owner.userId,
              },
            }
          : {}),
        peerId,
      }),
    ),
    updates: input.updates.map((update) => ({
      dependencies: update.dependencies.map((dependency) => ({
        endCounter: toCounterBigInt(dependency.endCounter, "endCounter"),
        peerId: dependency.peerId,
      })),
      spans: update.spans.map((span) => ({
        endCounter: toCounterBigInt(span.endCounter, "endCounter"),
        peerId: span.peerId,
      })),
    })),
    writerDeviceName: input.writerDeviceName,
    writerKeyFingerprint: input.writerKeyFingerprint,
    writerUserId: input.writerUserId,
  });

  if (!response.writerOwner) {
    throw new Error("JudgeDocumentPeerSpans response missing writerOwner");
  }
  const writerOwner: DocumentPeerOwner = {
    deviceId: response.writerOwner.deviceId,
    keyFingerprint: response.writerOwner.keyFingerprint,
    userId: response.writerOwner.userId,
  };
  const peerFrontiers: DocumentPeerFrontier[] = response.peerFrontiers.map(
    (frontier) => ({
      committedEndCounter: Number(frontier.committedEndCounter),
      peerId: frontier.peerId,
    }),
  );

  switch (response.kind) {
    case DocumentPeerVerdictKind.ACCEPTED:
      return {
        claimedPeerIds: [...response.claimedPeerIds],
        kind: "accepted",
        writerOwner,
      };
    case DocumentPeerVerdictKind.PEER_OWNED:
      return {
        kind: "peer_owned",
        peerFrontiers,
        writerOwner,
      };
    case DocumentPeerVerdictKind.DEPENDENCY_UNCOMMITTED:
      return {
        kind: "dependency_uncommitted",
        peerFrontiers,
        writerOwner,
      };
    default:
      throw new Error(
        `Unexpected JudgeDocumentPeerSpans verdict kind: ${String(response.kind)}`,
      );
  }
}
