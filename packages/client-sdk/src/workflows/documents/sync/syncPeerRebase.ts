import { createPendingUpdateFields } from "../../../data/documents/documentSync";
import type { PeerRefusal } from "../../../data/documents/shared/sync/peerRefusalRecovery";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import type { PendingUpdateFields } from "../../../data/persistence/documents/records";
import type {
  DocumentPeerRebaseOutcome,
  RemoteDocumentSyncPass,
} from "./remoteDocumentSyncPass";

/** The abandon reason when the queue already starts at every regressed frontier. */
const PEER_RELAY_ALREADY_QUEUED = "peer-relay-already-queued";

/**
 * Whether a recovery left a queue a new pass must send: it replaced the
 * queue, or lost a race to a change that did. A refusal with nothing to cut
 * or relay leaves the queue the server just refused, so asking for another
 * pass would only draw the same refusal.
 */
export function peerRebaseChangedQueue(
  outcome: DocumentPeerRebaseOutcome,
): boolean {
  switch (outcome) {
    case "rebased":
    case "relayed":
    case "superseded":
      return true;
    case "nothing_to_cut":
    case "nothing_to_relay":
      return false;
  }
}

/**
 * What a rebase or a relay hands its install: the ordered update segments it
 * queues, and what the device knew was committed, which the install records.
 */
export function queuedRecoveryUpdates(recovery: {
  readonly committedVersion: string;
  readonly updates: readonly Uint8Array[];
}): {
  readonly committedVersion: string;
  readonly pendingUpdates: PendingUpdateFields[];
} {
  const pendingUpdates = recovery.updates.flatMap((update) => {
    const fields = createPendingUpdateFields(update);
    return fields ? [fields] : [];
  });
  if (pendingUpdates.length === 0) {
    throw new Error("Peer recovery produced no update to send");
  }
  return { committedVersion: recovery.committedVersion, pendingUpdates };
}

async function reportTerminalPeerRefusal(
  sync: RemoteDocumentSyncPass,
  failure: DocumentSyncSubmitFailure,
): Promise<void> {
  if (sync.stillCurrent?.() === false) return;
  failure.report();
  await sync.onTerminalSubmitFailure?.(failure);
  sync.onSyncAbandoned?.("the sync submit failed terminally");
}

/**
 * Another user owns a peer the queued updates extend, or they depend on an
 * operation nobody committed. Hand the refusal to the host's recovery and
 * end the pass without a result: a rebase or a relay changes the queue, and
 * the host requests the pass that sends it. One that finds `nothing_to_relay`
 * leaves no terminal failure row because the queue already starts at every
 * regressed frontier. One that finds nothing to cut, or that fails, leaves
 * the server's own refusal terminal for this pass; a failure is rethrown.
 */
export async function rebaseAfterPeerRefusal(
  sync: RemoteDocumentSyncPass,
  request: {
    readonly failure: DocumentSyncSubmitFailure;
    readonly refusal: PeerRefusal;
  },
): Promise<null> {
  const rebase = sync.rebaseOntoFreshPeer;
  if (!rebase) {
    await reportTerminalPeerRefusal(sync, request.failure);
    return null;
  }
  let outcome: Awaited<ReturnType<typeof rebase>>;
  try {
    outcome = await rebase(request.refusal);
  } catch (error) {
    await reportTerminalPeerRefusal(sync, request.failure);
    throw error;
  }
  switch (outcome) {
    case "nothing_to_cut":
      await reportTerminalPeerRefusal(sync, request.failure);
      return null;
    case "nothing_to_relay":
      if (sync.stillCurrent?.() !== false) {
        sync.onSyncAbandoned?.(PEER_RELAY_ALREADY_QUEUED);
      }
      return null;
    case "rebased":
    case "relayed":
    case "superseded":
      return null;
  }
}
