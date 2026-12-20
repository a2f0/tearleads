import type { DocumentAttachmentStatus } from "../../client";
import type { DocumentAttachment } from "../../data/documents/documentAttachment";
import type { DomainScope } from "../../data/shared/domainScope";
import type { EngineClient } from "../../engine";
import type { DocumentSnapshot } from "../../stores/documents/types";
import { isEngineSyncReady } from "../engineSyncStatus";
import {
  type EngineAttachmentBlobProbeResult,
  probeEngineAttachmentBlobKey,
} from "./engineDocumentStoreHelpers";

/** What the check of a document's files needs from its store. */
export interface HeldFilesContext {
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getDocumentId: () => string | null;
  /** A new one after every sign-out and every later sign-in. */
  readonly getDomainScope: () => DomainScope;
  /** The file that the engine records for a slot, also when it is lost. */
  readonly getRecordedStorageKey: (slotId: string) => string | undefined;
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

function recordedKeyOf(
  ctx: HeldFilesContext,
  slotId: string,
): string | undefined {
  return (
    ctx.getStorageKeysBySlot()[slotId] ?? ctx.getRecordedStorageKey(slotId)
  );
}

function attachmentIn(
  ctx: HeldFilesContext,
  slotId: string,
): DocumentAttachment | undefined {
  return ctx
    .getSnapshot()
    .attachments.find((attachment) => attachment.slotId === slotId);
}

/** Shows a slot's file, or that it is lost. */
function showFile(
  ctx: HeldFilesContext,
  slotId: string,
  storageKey: string | null,
): void {
  const keys = { ...ctx.getStorageKeysBySlot() };
  const statuses = { ...ctx.getStatusBySlot() };
  if (storageKey === null) {
    delete keys[slotId];
    statuses[slotId] = "unavailable";
  } else {
    keys[slotId] = storageKey;
    delete statuses[slotId];
  }
  ctx.setAttachmentMeta(keys, statuses);
}

/**
 * Shows what a read found. Without a recorded file a missing one is not lost:
 * its first download is still due. A failed read is no finding.
 */
function showFinding(
  ctx: HeldFilesContext,
  slotId: string,
  recordedKey: string | undefined,
  probe: EngineAttachmentBlobProbeResult,
): void {
  if (probe.status === "found") {
    if (ctx.getStorageKeysBySlot()[slotId] !== probe.storageKey) {
      showFile(ctx, slotId, probe.storageKey);
    }
  } else if (
    probe.status === "missing" &&
    recordedKey !== undefined &&
    ctx.getStatusBySlot()[slotId] !== "unavailable"
  ) {
    showFile(ctx, slotId, null);
  }
}

/** Looks for the file of one attachment and shows the result. */
async function checkFile(ctx: HeldFilesContext, slotId: string): Promise<void> {
  for (;;) {
    const attachment = attachmentIn(ctx, slotId);
    if (!attachment) return;
    const { contentSha256 } = attachment;
    const keysBefore = ctx.getStorageKeysBySlot();
    const recordedKey = recordedKeyOf(ctx, slotId);
    const probe = await probeEngineAttachmentBlobKey(
      ctx.client,
      contentSha256,
      recordedKey,
    );
    // Another file arrived during the read, so look for that one.
    const isCurrent =
      recordedKeyOf(ctx, slotId) === recordedKey &&
      attachmentIn(ctx, slotId)?.contentSha256 === contentSha256;
    if (!isCurrent) continue;
    // The same file may have come back during the read.
    const mayBeBack = ctx.getStorageKeysBySlot() !== keysBefore;
    if (probe.status === "missing" && mayBeBack) continue;
    showFinding(ctx, slotId, recordedKey, probe);
    return;
  }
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
  for (const { slotId } of ctx.getSnapshot().attachments) {
    await checkFile(ctx, slotId);
  }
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
  for (const { slotId } of ctx.getSnapshot().attachments) {
    if (ctx.getStatusBySlot()[slotId] === "unavailable") {
      await checkFile(ctx, slotId);
    }
  }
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
