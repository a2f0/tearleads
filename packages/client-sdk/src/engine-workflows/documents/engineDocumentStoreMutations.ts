import type { DocumentStore, DocumentsRuntime } from "../../client";
import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type {
  DocumentMutationOptions,
  DocumentStructuredFieldPatch,
} from "../../stores/documents/types";
import { MAX_EDIT_ATTEMPTS } from "./engineDocumentEditRecovery";
import {
  findSavedDocumentUpgrade,
  rawDocumentMatchesBeforeSave,
} from "./engineDocumentEngineLoss";
import { runEngineCheckHeldAttachments } from "./engineDocumentHeldFiles";
import {
  type EngineDocumentOpsContext,
  requestEngineDocumentSync,
  requestEngineDocumentSyncAndWait,
  runEngineAttachFiles,
  runEngineRelinkDocument,
  runEngineReplaceAttachment,
  runEngineRestoreDocumentContent,
} from "./engineDocumentStoreOps";
import {
  creationOf,
  type EngineDocumentSessionConfig,
} from "./engineDocumentStoreState";
import type { EngineDocumentFieldPatch } from "./engineDocumentTypedFields";

export function applyJoiningOpenOptions(
  config: EngineDocumentSessionConfig,
  next: {
    readonly containerId?: string | null | undefined;
    readonly createIfMissing?: boolean | undefined;
    readonly createOnFirstWrite?: boolean | undefined;
    readonly deferInitialUpdate?: boolean | undefined;
    readonly documentId?: string | null | undefined;
    readonly initialDocumentKind?: StoredDocumentKind | undefined;
    readonly initialRows?:
      | ReadonlyArray<Readonly<Record<string, string>>>
      | undefined;
    readonly initialStructuredFields?: DocumentStructuredFieldPatch | undefined;
    readonly initialText?: string | undefined;
  },
): void {
  if (next.containerId !== undefined) config.containerId = next.containerId;
  if (next.documentId !== undefined) config.documentId = next.documentId;
  if (next.createIfMissing === false) return;
  // The first opener may want it created now, or have content for it.
  if (config.creation !== "on-opening") config.creation = creationOf(next);
  if (next.initialDocumentKind !== undefined) {
    config.initialDocumentKind = next.initialDocumentKind;
  }
  if (next.initialText !== undefined) config.initialText = next.initialText;
  if (next.initialStructuredFields !== undefined) {
    config.initialStructuredFields = next.initialStructuredFields;
  }
  if (next.initialRows !== undefined) config.initialRows = next.initialRows;
  if (next.deferInitialUpdate !== undefined) {
    config.deferInitialUpdate = next.deferInitialUpdate;
  }
}

function normalizeStructuredFieldPatch(
  patch: DocumentStructuredFieldPatch,
): Record<string, string | null> {
  const normalized: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(patch)) {
    normalized[key] = value === undefined ? null : value;
  }
  return normalized;
}

function applyFieldPatch(
  base: Readonly<Record<string, string>>,
  patch: EngineDocumentFieldPatch,
): Readonly<Record<string, string>> {
  const next: Record<string, string> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

async function upgradeEngineDocumentKindAndReopen(input: {
  readonly ctx: EngineDocumentOpsContext;
  readonly edit: number;
  readonly isSessionOpen: () => boolean;
  readonly kind: Exclude<StoredDocumentKind, "note">;
  readonly patch: EngineDocumentFieldPatch;
  readonly runtime: DocumentsRuntime;
  readonly savedText: string;
  readonly setInitialDocumentKind: (kind: StoredDocumentKind) => void;
}): Promise<void> {
  const {
    ctx,
    isSessionOpen,
    kind,
    patch,
    runtime,
    savedText,
    setInitialDocumentKind,
  } = input;
  const snap = ctx.getSnapshot();
  const savedFields = applyFieldPatch(snap.structuredFields, patch);
  let actualKind: StoredDocumentKind = kind;
  await ctx.runExclusiveWhileClosed(async () => {
    const containerId = ctx.getContainerId();
    const documentId = ctx.getDocumentId();
    const response = await ctx.client.dispatch({
      method: "saveDocument",
      params: {
        ...(containerId ? { containerId } : {}),
        ...(documentId ? { documentId } : {}),
        documentKind: kind,
        fields: { ...snap.structuredFields, ...patch },
        ...(snap.icon ? { icon: snap.icon } : {}),
        localId: ctx.localId,
        ...(runtime.auth.organizationId
          ? { organizationId: runtime.auth.organizationId }
          : {}),
        text: savedText,
        ...(runtime.auth.userId ? { userId: runtime.auth.userId } : {}),
      },
    });
    if (response.kind === "documentSaved") {
      actualKind = response.result.documentKind;
    }
    setInitialDocumentKind(kind);
    ctx.storedTypedFields(input.edit);
  });
  // A document that nobody has open is not opened again, which would show it.
  if (!isSessionOpen()) {
    ctx.applySavedKind(
      actualKind,
      actualKind === kind
        ? savedFields
        : (ctx.getEngineSession()?.structuredFields ?? {}),
    );
  }
}

type OpenAsKindInput = Omit<
  Parameters<typeof upgradeEngineDocumentKindAndReopen>[0],
  "savedText"
> & {
  readonly isCurrent: () => boolean;
};

async function checkSavedKindAfterLoss(
  input: OpenAsKindInput,
  beforeAlreadyMatched: boolean,
  savedText: string,
): Promise<"cancelled" | "done" | "pending"> {
  const check = await findSavedDocumentUpgrade({
    beforeAlreadyMatched,
    client: input.ctx.client,
    expectedKind: input.kind,
    expectedText: savedText,
    localId: input.ctx.localId,
    patch: input.patch,
    stillCurrent: input.isCurrent,
  });
  if (check.kind !== "done") return check.kind;
  input.setInitialDocumentKind(input.kind);
  input.ctx.storedTypedFields(input.edit);
  input.ctx.applySavedKind(
    check.actualKind,
    check.actualKind === input.kind
      ? applyFieldPatch(input.ctx.getSnapshot().structuredFields, input.patch)
      : (input.ctx.getEngineSession()?.structuredFields ?? {}),
  );
  return "done";
}

type KindUpgradeOutcome = "open" | "open-after-loss" | "refused" | "saved";

async function attemptSaveKind(
  input: OpenAsKindInput,
  savedText: string,
  attempt: number,
): Promise<"retry" | "saved"> {
  try {
    await upgradeEngineDocumentKindAndReopen({ ...input, savedText });
    return "saved";
  } catch (error) {
    if (attempt >= MAX_EDIT_ATTEMPTS || !isEngineLostError(error)) throw error;
    return "retry";
  }
}

async function captureAndSaveKind(
  input: OpenAsKindInput,
  attempt: number,
): Promise<
  | { readonly kind: "refused" | "saved" }
  | {
      readonly beforeAlreadyMatched: boolean;
      readonly kind: "retry";
      readonly savedText: string;
    }
> {
  const savedText = input.ctx.getSnapshot().text;
  const beforeAlreadyMatched = await rawDocumentMatchesBeforeSave({
    client: input.ctx.client,
    expectedText: savedText,
    localId: input.ctx.localId,
    patch: input.patch,
    stillCurrent: input.isCurrent,
  });
  if (beforeAlreadyMatched === "cancelled") return { kind: "refused" };
  const result = await attemptSaveKind(input, savedText, attempt);
  return result === "saved"
    ? { kind: "saved" }
    : { beforeAlreadyMatched, kind: "retry", savedText };
}

/**
 * Opens the document as one of `kind`, and saves it as one if it is another.
 * A lost engine may have saved it, so the document is opened again and raw
 * Loro fields are checked via `readDocument` (since Rust `save_document_core`
 * preserves an existing document's kind while writing its fields).
 */
async function openAsKind(input: OpenAsKindInput): Promise<KindUpgradeOutcome> {
  if (!(await input.ctx.openForWriting(input.isCurrent))) return "refused";
  if (input.ctx.getSnapshot().documentKind === input.kind) return "open";
  let lastAttempt = await captureAndSaveKind(input, 1);
  if (lastAttempt.kind !== "retry") return lastAttempt.kind;
  for (let attempt = 2; ; attempt += 1) {
    if (!(await input.ctx.openForWriting(input.isCurrent))) return "refused";
    if (input.ctx.getSnapshot().documentKind === input.kind) {
      return "open-after-loss";
    }
    const recovered = await checkSavedKindAfterLoss(
      input,
      lastAttempt.beforeAlreadyMatched,
      lastAttempt.savedText,
    );
    if (recovered === "cancelled") return "refused";
    if (recovered === "done") return "saved";
    lastAttempt = await captureAndSaveKind(input, attempt);
    if (lastAttempt.kind !== "retry") return lastAttempt.kind;
  }
}

function isEditStillCurrent(
  editOptions?: DocumentMutationOptions | undefined,
): boolean {
  return !editOptions?.stillCurrent || editOptions.stillCurrent();
}

async function settleDeferredDocumentBirthIfNeeded(
  ctx: EngineDocumentOpsContext,
  editOptions?: DocumentMutationOptions | undefined,
): Promise<void> {
  if (
    editOptions?.deferRemoteSync === true ||
    !ctx.isDeferredBirth() ||
    !isEditStillCurrent(editOptions)
  ) {
    return;
  }
  await ctx.settleDeferredInitialUpdate();
}

async function runEngineSetStructuredFields(input: {
  readonly ctx: EngineDocumentOpsContext;
  readonly edit: number;
  readonly editOptions?: DocumentMutationOptions | undefined;
  readonly getRuntime: () => DocumentsRuntime;
  readonly isSessionOpen: () => boolean;
  readonly kind: Exclude<StoredDocumentKind, "note">;
  readonly normalized: EngineDocumentFieldPatch;
  readonly setInitialDocumentKind: (kind: StoredDocumentKind) => void;
}): Promise<void> {
  const { ctx, edit, editOptions, kind, setInitialDocumentKind } = input;
  const isCurrent = () => isEditStillCurrent(editOptions);
  const giveUp = () =>
    isCurrent() ? ctx.failTypedFields(edit) : ctx.withdrawTypedFields(edit);
  // Values that could not be stored before go along with these.
  const patch = { ...ctx.unsavedFieldPatch(), ...input.normalized };
  try {
    if (isCurrent() && !input.isSessionOpen()) setInitialDocumentKind(kind);
    const opened = await openAsKind({
      ctx,
      edit,
      isCurrent,
      isSessionOpen: input.isSessionOpen,
      kind,
      patch,
      runtime: input.getRuntime(),
      setInitialDocumentKind,
    });
    if (opened === "refused") giveUp();
    if (opened !== "open" && opened !== "open-after-loss") return;
    const applied = await ctx.applyEdit(
      { kind: "patchFields", patch },
      {
        commitMode: editOptions?.deferRemoteSync
          ? "deferRemoteSync"
          : "immediate",
        mayAlreadyBeStored: opened === "open-after-loss",
        onBeforeApplySnapshot: () => ctx.storedTypedFields(edit),
        stillCurrent: editOptions?.stillCurrent,
      },
    );
    if (!applied) {
      giveUp();
      return;
    }
    await settleDeferredDocumentBirthIfNeeded(ctx, editOptions);
  } catch (error) {
    giveUp();
    throw error;
  }
}

async function runEngineAddRow(
  ctx: EngineDocumentOpsContext,
  userId: string | null,
  fields: Record<string, string>,
  editOptions?: DocumentMutationOptions | undefined,
): Promise<string | null> {
  const rowId = crypto.randomUUID();
  const applied = await ctx.applyEdit(
    {
      fields,
      kind: "upsertRow",
      replaceAllFields: true,
      rowId,
      ...(userId ? { userId } : {}),
    },
    { stillCurrent: editOptions?.stillCurrent },
  );
  return applied ? rowId : null;
}

export function createEngineDocumentStoreMethods(input: {
  readonly ctx: EngineDocumentOpsContext;
  readonly enqueue: <T>(work: () => Promise<T>) => Promise<T>;
  readonly getRuntime: () => DocumentsRuntime;
  readonly isSessionOpen: () => boolean;
  readonly setInitialDocumentKind: (kind: StoredDocumentKind) => void;
}): Pick<
  DocumentStore,
  | "addRow"
  | "attachFiles"
  | "checkHeldAttachments"
  | "discardLocalState"
  | "relink"
  | "removeAttachment"
  | "removeRow"
  | "replaceAttachment"
  | "requestRemoteSync"
  | "requestRemoteSyncAndWait"
  | "requestSync"
  | "restoreContent"
  | "setIcon"
  | "setStructuredFields"
  | "setText"
  | "updateRowFields"
> {
  const { ctx, enqueue, getRuntime } = input;
  const userIdOf = () => getRuntime().auth.userId;

  return {
    addRow: (fields, editOptions) =>
      enqueue(() => runEngineAddRow(ctx, userIdOf(), fields, editOptions)),
    attachFiles: (files) => enqueue(() => runEngineAttachFiles(ctx, files)),
    checkHeldAttachments: () => runEngineCheckHeldAttachments(ctx),
    discardLocalState: async () => false,
    relink: (relinkInput) =>
      enqueue(() => runEngineRelinkDocument(ctx, relinkInput)),
    removeAttachment: (slotId) =>
      enqueue(async () => {
        await ctx.applyEdit({ kind: "removeAttachments", slotIds: [slotId] });
      }),
    removeRow: (id, editOptions) =>
      enqueue(async () => {
        await ctx.applyEdit(
          { kind: "deleteRow", rowId: id },
          { stillCurrent: editOptions?.stillCurrent },
        );
      }),
    replaceAttachment: (slotId, file) =>
      enqueue(() => runEngineReplaceAttachment(ctx, slotId, file)),
    requestRemoteSync() {
      void requestEngineDocumentSync(ctx, true, false);
    },
    requestRemoteSyncAndWait: (signal) =>
      requestEngineDocumentSyncAndWait(ctx, signal),
    requestSync() {
      void requestEngineDocumentSync(ctx, false, true);
    },
    restoreContent: (content, restoreOptions) =>
      enqueue(() =>
        runEngineRestoreDocumentContent(ctx, content, restoreOptions),
      ),
    setIcon: (icon, editOptions) =>
      enqueue(() =>
        ctx.applyEdit(
          { icon, kind: "setIcon" },
          { stillCurrent: editOptions?.stillCurrent },
        ),
      ),
    setStructuredFields: (kind, patch, editOptions) => {
      if (!isEditStillCurrent(editOptions)) return Promise.resolve();
      const normalized = normalizeStructuredFieldPatch(patch);
      const edit = ctx.showTypedFields(kind, normalized);
      return enqueue(() =>
        runEngineSetStructuredFields({
          ctx,
          edit,
          editOptions,
          getRuntime,
          isSessionOpen: input.isSessionOpen,
          kind,
          normalized,
          setInitialDocumentKind: input.setInitialDocumentKind,
        }),
      );
    },
    setText: (value) => {
      const seq = ctx.showTypedText(value);
      return enqueue(() => ctx.writeTypedText(value, seq));
    },
    updateRowFields: (id, patch, editOptions) =>
      enqueue(async () => {
        const userId = userIdOf();
        await ctx.applyEdit(
          {
            fields: patch,
            kind: "upsertRow",
            replaceAllFields: false,
            rowId: id,
            ...(userId ? { userId } : {}),
          },
          { stillCurrent: editOptions?.stillCurrent },
        );
      }),
  };
}
