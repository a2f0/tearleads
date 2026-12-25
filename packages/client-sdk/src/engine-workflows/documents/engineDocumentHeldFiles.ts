import type {
  EngineCheckedDocumentFile,
  EngineDocumentFileRef,
} from "@tearleads/core/engine-wasm";
import type { DocumentAttachmentStatus } from "../../client";
import type { DomainScope } from "../../data/shared/domainScope";
import type { EngineClient } from "../../engine";
import type { DocumentSnapshot } from "../../stores/documents/types";
import { isEngineSyncReady } from "../engineSyncStatus";

/** What the check of a document's files needs from its store. */
export interface HeldFilesContext {
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getDocumentId: () => string | null;
  /** A new one after every sign-out and every later sign-in. */
  readonly getDomainScope: () => DomainScope;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getStatusBySlot: () => Readonly<
    Record<string, DocumentAttachmentStatus>
  >;
  /** A new object after every edit, attached file, and answer of the engine. */
  readonly getStorageKeysBySlot: () => Readonly<Record<string, string>>;
  readonly isOnline: () => boolean;
  readonly isSignedIn: () => boolean;
  readonly localId: string;
  readonly setAttachmentMeta: (
    storageKeys: Readonly<Record<string, string>>,
    statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
  ) => void;
}

/** The lost files that were asked for under each sign-in of a client. */
const lostFilesAskedFor = new WeakMap<
  EngineClient,
  WeakMap<DomainScope, Set<string>>
>();

/**
 * A client can outlive a sign-out, which drops the requests that the engine has
 * not worked on yet. So they count only for the sign-in they were made under.
 * Every sign-in keeps its own files, because a note that is not on screen can
 * still have the scope of an earlier one.
 */
function askedFor(ctx: HeldFilesContext): Set<string> {
  const scope = ctx.getDomainScope();
  const byScope =
    lostFilesAskedFor.get(ctx.client) ??
    new WeakMap<DomainScope, Set<string>>();
  const files = byScope.get(scope) ?? new Set<string>();
  lostFilesAskedFor.set(ctx.client, byScope.set(scope, files));
  return files;
}

/** Which of the files the device has. Fails if the engine does not answer. */
export async function checkEngineDocumentFiles(
  { client, localId }: Pick<HeldFilesContext, "client" | "localId">,
  attachments: ReadonlyArray<EngineDocumentFileRef>,
): Promise<ReadonlyArray<EngineCheckedDocumentFile>> {
  const files = attachments.map(({ contentSha256, slotId }) => ({
    contentSha256,
    slotId,
  }));
  const answer = await client.dispatch({
    files,
    localId,
    method: "checkDocumentFiles",
  });
  if (answer.kind !== "documentFilesChecked") {
    throw new Error(`Unexpected answer to a check of files: ${answer.kind}`);
  }
  return answer.files;
}

/** Shows a file that is here, or that it is lost. Anything else is no finding. */
function showFinding(
  ctx: HeldFilesContext,
  file: EngineCheckedDocumentFile,
): void {
  const { slotId } = file;
  const keys = { ...ctx.getStorageKeysBySlot() };
  const statuses = { ...ctx.getStatusBySlot() };
  if (file.state === "held") {
    if (keys[slotId] !== undefined) return;
    keys[slotId] = file.storageKey;
    delete statuses[slotId];
  } else {
    if (file.state !== "lost" || statuses[slotId] === "unavailable") return;
    delete keys[slotId];
    statuses[slotId] = "unavailable";
  }
  ctx.setAttachmentMeta(keys, statuses);
}

/** The attachments in `slotIds` whose file the document names now. */
function namedFiles(
  ctx: HeldFilesContext,
  slotIds: ReadonlyArray<string>,
): ReadonlyArray<EngineDocumentFileRef> {
  return ctx
    .getSnapshot()
    .attachments.filter(({ slotId }) => slotIds.includes(slotId));
}

/**
 * Looks for the files in `slotIds` and shows the result. During the check, an edit
 * can bring another file into a slot, or the lost one back. Then it asks again.
 */
async function checkFiles(
  ctx: HeldFilesContext,
  slotIds: ReadonlyArray<string>,
): Promise<void> {
  let asked = namedFiles(ctx, slotIds);
  while (asked.length > 0) {
    const keysBefore = ctx.getStorageKeysBySlot();
    const files = await checkEngineDocumentFiles(ctx, asked).catch(() => null);
    // Without an answer, nothing is known about the files.
    if (!files) return;
    const mayBeBack = ctx.getStorageKeysBySlot() !== keysBefore;
    const named = namedFiles(ctx, slotIds);
    const isOutdated = ({ slotId, state }: EngineCheckedDocumentFile) =>
      (state === "lost" && mayBeBack) ||
      contentOf(named, slotId) !== contentOf(asked, slotId);
    for (const file of files) if (!isOutdated(file)) showFinding(ctx, file);
    const outdated = files.filter(isOutdated).map(({ slotId }) => slotId);
    asked = named.filter(({ slotId }) => outdated.includes(slotId));
  }
}

function contentOf(
  files: ReadonlyArray<EngineDocumentFileRef>,
  slotId: string,
): string | undefined {
  return files.find((file) => file.slotId === slotId)?.contentSha256;
}

/** The lost files to ask for now: none while offline or signed out. */
function unaskedLostFiles(ctx: HeldFilesContext): ReadonlyArray<string> {
  if (!ctx.isOnline() || !ctx.isSignedIn()) return [];
  const statuses = ctx.getStatusBySlot();
  const asked = askedFor(ctx);
  return ctx
    .getSnapshot()
    .attachments.filter(({ slotId }) => statuses[slotId] === "unavailable")
    .map(
      ({ contentSha256, slotId }) =>
        `${ctx.localId}:${slotId}:${contentSha256}`,
    )
    .filter((file) => !asked.has(file));
}

/**
 * Asks for the lost files while online, and once per file, because the server
 * may not have it either. A request that fails does not count. The engine queues
 * a download by itself only for an attachment without a row.
 *
 * Only for a sync that runs for the user: before that, nothing works on it. For
 * a moment after a sign-out the engine still reports such a sync.
 */
export async function requestLostFiles(ctx: HeldFilesContext): Promise<void> {
  const documentId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  if (!documentId) return;
  const files = unaskedLostFiles(ctx);
  if (files.length === 0) return;
  const asked = askedFor(ctx);
  for (const file of files) asked.add(file);
  if (await requestEngineAttachmentSync(ctx, documentId)) return;
  for (const file of files) asked.delete(file);
}

/**
 * Looks for the local file of every attachment, marks a lost one as
 * `unavailable`, and asks for it. If sync does not run yet, the store asks as
 * soon as a status says that it does.
 */
export async function runEngineCheckHeldAttachments(
  ctx: HeldFilesContext,
): Promise<void> {
  if (!(await ctx.ensureInitialized())) return;
  const { attachments } = ctx.getSnapshot();
  await checkFiles(
    ctx,
    attachments.map(({ slotId }) => slotId),
  );
  if (unaskedLostFiles(ctx).length === 0) return;
  const scope = ctx.getDomainScope();
  const isReady = await ctx.client.dispatch({ method: "syncStatus" }).then(
    (answer) =>
      answer.kind === "syncStatus" && isEngineSyncReady(answer.status),
    () => false,
  );
  // An answer from before another sign-in says nothing about its sync.
  if (isReady && ctx.getDomainScope() === scope) await requestLostFiles(ctx);
}

/** After a sync: looks again for the files that were lost, and only for them. */
export async function recheckLostFiles(ctx: HeldFilesContext): Promise<void> {
  const statuses = ctx.getStatusBySlot();
  await checkFiles(
    ctx,
    Object.keys(statuses).filter(
      (slotId) => statuses[slotId] === "unavailable",
    ),
  );
}

/** Returns whether the engine took the request. */
export function requestEngineAttachmentSync(
  ctx: Pick<HeldFilesContext, "client" | "localId">,
  documentId: string,
): Promise<boolean> {
  return ctx.client
    .dispatch({
      documentId,
      localId: ctx.localId,
      method: "syncRequestAttachmentSync",
    })
    .then(
      () => true,
      () => false,
    );
}
