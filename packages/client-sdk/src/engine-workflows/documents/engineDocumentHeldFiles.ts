import type { DocumentAttachmentStatus } from "../../client";
import type { DocumentAttachment } from "../../data/documents/documentAttachment";
import type { EngineClient } from "../../engine";
import type { DocumentSnapshot } from "../../stores/documents/types";
import {
  type EngineAttachmentBlobProbeResult,
  probeEngineAttachmentBlobKey,
} from "./engineDocumentStoreHelpers";

/** What the check of a document's files needs from its store. */
export interface HeldFilesContext {
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getDocumentId: () => string | null;
  /** The file that the engine records for a slot, also when it is lost. */
  readonly getRecordedStorageKey: (slotId: string) => string | undefined;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getStatusBySlot: () => Readonly<
    Record<string, DocumentAttachmentStatus>
  >;
  readonly getStorageKeysBySlot: () => Readonly<Record<string, string>>;
  readonly isOnline: () => boolean;
  readonly localId: string;
  readonly setAttachmentMeta: (
    storageKeys: Readonly<Record<string, string>>,
    statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
  ) => void;
}

interface FileFinding {
  readonly attachment: DocumentAttachment;
  readonly probe: EngineAttachmentBlobProbeResult;
  /** The file that was looked for. Without one, no download has finished yet. */
  readonly recordedKey: string | undefined;
}

/** Lost files that were asked for since the engine's client was made. */
const lostFilesAskedFor = new WeakMap<EngineClient, Set<string>>();

function recordedKeyOf(
  ctx: HeldFilesContext,
  slotId: string,
): string | undefined {
  return (
    ctx.getStorageKeysBySlot()[slotId] ?? ctx.getRecordedStorageKey(slotId)
  );
}

/** Whether the document still records what the check looked for. */
function isCurrent(ctx: HeldFilesContext, finding: FileFinding): boolean {
  const { contentSha256, slotId } = finding.attachment;
  return (
    recordedKeyOf(ctx, slotId) === finding.recordedKey &&
    ctx
      .getSnapshot()
      .attachments.some(
        (current) =>
          current.slotId === slotId && current.contentSha256 === contentSha256,
      )
  );
}

/**
 * Looks for the files of `attachments`, shows the result, and returns the lost
 * ones. An attachment without a recorded file is not lost: its first download is
 * still due. A failed read is no finding.
 */
async function findLostFiles(
  ctx: HeldFilesContext,
  attachments: ReadonlyArray<DocumentAttachment>,
): Promise<ReadonlyArray<DocumentAttachment>> {
  const findings: FileFinding[] = [];
  for (const attachment of attachments) {
    const recordedKey = recordedKeyOf(ctx, attachment.slotId);
    const probe = await probeEngineAttachmentBlobKey(
      ctx.client,
      attachment.contentSha256,
      recordedKey,
    );
    findings.push({ attachment, probe, recordedKey });
  }

  let changed = false;
  const lost: DocumentAttachment[] = [];
  const nextKeys = { ...ctx.getStorageKeysBySlot() };
  const nextStatuses = { ...ctx.getStatusBySlot() };
  for (const finding of findings) {
    if (!isCurrent(ctx, finding)) continue;
    const { attachment, probe, recordedKey } = finding;
    const { slotId } = attachment;
    if (probe.status === "found" && nextKeys[slotId] !== probe.storageKey) {
      nextKeys[slotId] = probe.storageKey;
      delete nextStatuses[slotId];
      changed = true;
    } else if (probe.status === "missing" && recordedKey !== undefined) {
      lost.push(attachment);
      if (nextStatuses[slotId] === "unavailable") continue;
      delete nextKeys[slotId];
      nextStatuses[slotId] = "unavailable";
      changed = true;
    }
  }
  if (changed) ctx.setAttachmentMeta(nextKeys, nextStatuses);
  return lost;
}

/**
 * Looks for the local file of every attachment and marks a lost one as
 * `unavailable`. The engine queues a download by itself only for an attachment
 * without a row, so a lost file is asked for here: while online, and once per
 * file, because the server may not have it either.
 */
export async function runEngineCheckHeldAttachments(
  ctx: HeldFilesContext,
): Promise<void> {
  if (!(await ctx.ensureInitialized())) return;
  const lost = await findLostFiles(ctx, ctx.getSnapshot().attachments);
  const documentId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  if (lost.length === 0 || !documentId || !ctx.isOnline()) return;

  const asked = lostFilesAskedFor.get(ctx.client) ?? new Set<string>();
  lostFilesAskedFor.set(ctx.client, asked);
  const askedBefore = asked.size;
  for (const { contentSha256, slotId } of lost) {
    asked.add(`${ctx.localId}:${slotId}:${contentSha256}`);
  }
  if (asked.size === askedBefore) return;
  await requestEngineAttachmentSync(ctx, documentId);
}

/** After a sync: looks again for the files that were lost, and only for them. */
export async function recheckLostFiles(ctx: HeldFilesContext): Promise<void> {
  const statuses = ctx.getStatusBySlot();
  await findLostFiles(
    ctx,
    ctx
      .getSnapshot()
      .attachments.filter(({ slotId }) => statuses[slotId] === "unavailable"),
  );
}

export async function requestEngineAttachmentSync(
  ctx: Pick<HeldFilesContext, "client" | "localId">,
  documentId: string,
): Promise<void> {
  await ctx.client
    .dispatch({
      documentId,
      localId: ctx.localId,
      method: "syncRequestAttachmentSync",
    })
    .catch(() => undefined);
}
