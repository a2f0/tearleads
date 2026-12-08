import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import {
  confirmDocumentSynced,
  type SeedRun,
} from "@tearleads/app-domain/seed";
import type { DocumentStore } from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import { type CliSession, withSession } from "./session";

// A group grant reaches a member's device as the organization read model and
// the folder's key wrap catch up, which takes a few round trips. Attempts
// stop at one deadline, which also bounds each attempt's discovery and sync.
const SETTLE_TIMEOUT_MS = 120_000;
const SETTLE_DELAY_MS = 250;

/** What folder grants and members' additions need from `--roster`. */
export interface FolderRoster {
  readonly apiBaseUrl: string;
  /** The recovery key of the member with this Continuity contact ID. */
  readonly memberRecoveryKey: (contactId: string) => string;
}

/** The one deadline every attempt of a wait shares. */
interface SettleDeadline {
  readonly signal: AbortSignal;
  /** Milliseconds left before the deadline. */
  readonly remainingMs: () => number;
}

async function settle<T>(
  step: (deadline: SettleDeadline) => Promise<T | null>,
  failure: string,
): Promise<T> {
  const until = Date.now() + SETTLE_TIMEOUT_MS;
  const deadline = {
    signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    remainingMs: () => Math.max(0, until - Date.now()),
  };
  while (!deadline.signal.aborted) {
    const result = await step(deadline);
    if (result !== null) return result;
    await Bun.sleep(SETTLE_DELAY_MS);
  }
  throw new Error(failure);
}

/** A shared document to add to: its folder, document, and dataset key. */
export interface SharedTarget {
  readonly folderId: string;
  readonly documentId: string;
  readonly key: string;
}

/** The document as the member's device sees it, once their write grant has reached it. */
async function openSharedDocument(
  member: CliSession,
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
  // an earlier attempt: drain it, then find the document on the device by ID.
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
  run: SeedRun<CliSession>,
  roster: FolderRoster,
  target: SharedTarget,
  author: string,
  edit: (store: DocumentStore) => Promise<boolean>,
): Promise<boolean> {
  const { session } = run;
  const organizationId = session.sdk.session.organizationId;
  if (!organizationId) throw new Error("Missing the owner's organization.");
  return withSession(
    {
      apiBaseUrl: roster.apiBaseUrl,
      recoveryKey: roster.memberRecoveryKey(author),
      tracer: session.tracer,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
    async (member) => {
      const store = await settle(
        (deadline) =>
          openSharedDocument(member, organizationId, target, deadline),
        `${author} could not open ${target.key}.`,
      );
      if (!(await edit(store))) return false;
      await confirmDocumentSynced(member, store, target.documentId, target.key);
      return true;
    },
  );
}
