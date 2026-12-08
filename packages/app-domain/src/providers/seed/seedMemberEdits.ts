import type { DocumentStore } from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import type { SeedAccountHost, SeedAccountSession } from "./seedAccountHost";
import { confirmDocumentSynced, type SeedRun } from "./seedDocument";
import { sleepWithAbort, throwIfSeedAborted } from "./seedSession";

// A group grant reaches a member's device as the organization read model and
// the folder's key wrap catch up, which takes a few round trips. Attempts
// stop at one deadline, which also bounds each attempt's discovery and sync.
const SETTLE_TIMEOUT_MS = 120_000;
const SETTLE_DELAY_MS = 250;

/** What folder grants and members' additions need from the roster. */
export interface FolderRoster {
  /** Signs in as each member. */
  readonly accounts: SeedAccountHost;
  /** The recovery key of the member with this Continuity contact ID. */
  readonly memberRecoveryKey: (contactId: string) => string;
}

/** The one deadline every attempt of a wait shares. */
interface SettleDeadline {
  /** Aborts at the deadline or when the seed is cancelled. */
  readonly signal: AbortSignal;
  /** Milliseconds left before the deadline. */
  readonly remainingMs: () => number;
}

async function settle<T>(
  step: (deadline: SettleDeadline) => Promise<T | null>,
  failure: string,
  cancel: AbortSignal,
): Promise<T> {
  // A cancellation before the first attempt would never reach the listener.
  throwIfSeedAborted(cancel);
  const until = Date.now() + SETTLE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETTLE_TIMEOUT_MS);
  const onCancel = () => controller.abort();
  cancel.addEventListener("abort", onCancel, { once: true });
  const deadline = {
    signal: controller.signal,
    remainingMs: () => Math.max(0, until - Date.now()),
  };
  try {
    while (!deadline.signal.aborted) {
      const result = await step(deadline);
      if (result !== null) return result;
      throwIfSeedAborted(cancel);
      await sleepWithAbort(SETTLE_DELAY_MS, cancel);
    }
    throwIfSeedAborted(cancel);
    throw new Error(failure);
  } finally {
    clearTimeout(timer);
    cancel.removeEventListener("abort", onCancel);
  }
}

/** A shared document to add to: its folder, document, and dataset key. */
export interface SharedTarget {
  readonly folderId: string;
  readonly documentId: string;
  readonly key: string;
}

/** The document as the member's device sees it, once their write grant has reached it. */
async function openSharedDocument(
  member: SeedAccountSession,
  organizationId: string,
  target: SharedTarget,
  deadline: SettleDeadline,
): Promise<DocumentStore | null> {
  const { sdk } = member;
  const { folderId, documentId } = target;
  // The shared folder joins the member's tree once their grant reaches it.
  await loadFolderTree(member, {
    organizationId,
    timeoutMs: deadline.remainingMs(),
  });
  // Discovery returns only what is new, so the document may have arrived in
  // an earlier attempt, or an earlier edit in the same session: drain it,
  // then find the document on the device by ID.
  let batch = await sdk.containerContents.discoverContainerDocuments(folderId);
  while (batch?.length && !deadline.signal.aborted) {
    batch = await sdk.containerContents.discoverContainerDocuments(folderId);
  }
  if (deadline.signal.aborted) return null;
  const localId = await sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = sdk.containerContents
    .documentLinks()
    .openDocument({ containerId: folderId, localId, documentId });
  if (
    !(await store.ensureInitialized()) ||
    !(await store.requestRemoteSyncAndWait(deadline.signal)) ||
    // A write grant can reach the device after the document does, and a
    // document that is not writable yet drops an edit without an error.
    !store.getSnapshot().canWrite
  )
    return null;
  return store;
}

/**
 * Signs in as the member, opens the shared document, and runs `edit` on it,
 * as a person would on their own device, then waits until the API holds the
 * change. `edit` resolves false when the document already has the change;
 * nothing is then waited for, and this resolves false too.
 */
export function editAsMember(
  run: SeedRun,
  roster: FolderRoster,
  target: SharedTarget,
  author: string,
  edit: (store: DocumentStore) => Promise<boolean>,
): Promise<boolean> {
  const { session } = run;
  const organizationId = session.sdk.session.organizationId;
  if (!organizationId) throw new Error("Missing the owner's organization.");
  return roster.accounts.withSession(
    roster.memberRecoveryKey(author),
    async (member) => {
      const store = await settle(
        (deadline) =>
          openSharedDocument(member, organizationId, target, deadline),
        `${author} could not open ${target.key}.`,
        session.signal,
      );
      if (!(await edit(store))) return false;
      await confirmDocumentSynced(member, store, target.documentId, target.key);
      return true;
    },
  );
}
