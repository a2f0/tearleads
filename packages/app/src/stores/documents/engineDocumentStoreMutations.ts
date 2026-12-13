import type {
  DocumentMutationOptions,
  DocumentStore,
  DocumentStructuredFieldPatch,
  DocumentsRuntime,
  EngineClient,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import {
  type EngineDocumentOpsContext,
  requestEngineDocumentSync,
  runEngineAttachFiles,
  runEngineCheckHeldAttachments,
  runEngineRelinkDocument,
  runEngineReplaceAttachment,
  runEngineRestoreDocumentContent,
} from "./engineDocumentStoreOps";

export interface EngineDocumentSessionConfig {
  containerId: string | null;
  createIfMissing: boolean;
  deferInitialUpdate: boolean;
  documentId: string | null;
  initialDocumentKind: StoredDocumentKind;
  initialRows: ReadonlyArray<Readonly<Record<string, string>>> | undefined;
  initialStructuredFields: DocumentStructuredFieldPatch | undefined;
  initialText: string;
}

export function applyJoiningOpenOptions(
  config: EngineDocumentSessionConfig,
  next: {
    readonly containerId?: string | null | undefined;
    readonly createIfMissing?: boolean | undefined;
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
  config.createIfMissing = true;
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

export async function applyInitialRowsToCreatedSession(input: {
  readonly applySessionSnapshot: (snap: EngineDocumentSessionSnapshot) => void;
  readonly client: EngineClient;
  readonly initialRows:
    | ReadonlyArray<Readonly<Record<string, string>>>
    | undefined;
  readonly localId: string;
  readonly userId: string | null;
}): Promise<void> {
  const { applySessionSnapshot, client, initialRows, localId, userId } = input;
  if (!initialRows || initialRows.length === 0) return;
  const rowEdits: EngineDocumentSessionEdit[] = initialRows.map((fields) => ({
    fields,
    kind: "upsertRow",
    replaceAllFields: true,
    rowId: crypto.randomUUID(),
    ...(userId ? { userId } : {}),
  }));
  const batchRes = await client.dispatch({
    method: "applyDocumentSessionEdit",
    params: {
      edit: { edits: rowEdits, kind: "batch" },
      localId,
      ...(userId ? { userId } : {}),
    },
  });
  if (batchRes.kind === "documentSessionSnapshot") {
    applySessionSnapshot(batchRes.snapshot);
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

async function upgradeEngineDocumentKindAndReopen(input: {
  readonly buildOpenParams: (
    overrideCreateIfMissing?: boolean,
  ) => EngineOpenDocumentSessionInput;
  readonly ctx: EngineDocumentOpsContext;
  readonly kind: Exclude<StoredDocumentKind, "note">;
  readonly normalizedPatch: Record<string, string | null>;
  readonly runtime: DocumentsRuntime;
  readonly setInitialDocumentKind: (kind: StoredDocumentKind) => void;
}): Promise<void> {
  const {
    buildOpenParams,
    ctx,
    kind,
    normalizedPatch,
    runtime,
    setInitialDocumentKind,
  } = input;
  const snap = ctx.getSnapshot();
  await ctx.closeSessionNow();
  const containerId = ctx.getContainerId();
  const documentId = ctx.getDocumentId();
  await ctx.client.dispatch({
    method: "saveDocument",
    params: {
      ...(containerId ? { containerId } : {}),
      ...(documentId ? { documentId } : {}),
      documentKind: kind,
      fields: { ...snap.structuredFields, ...normalizedPatch },
      ...(snap.icon ? { icon: snap.icon } : {}),
      localId: ctx.localId,
      ...(runtime.auth.organizationId
        ? { organizationId: runtime.auth.organizationId }
        : {}),
      text: snap.text,
      ...(runtime.auth.userId ? { userId: runtime.auth.userId } : {}),
    },
  });
  setInitialDocumentKind(kind);
  const reopened = await ctx.client.dispatch({
    method: "openDocumentSession",
    params: buildOpenParams(false),
  });
  if (reopened.kind === "documentSessionSnapshot") {
    ctx.applySessionSnapshot(reopened.snapshot);
  }
}

async function runEngineSetStructuredFields(input: {
  readonly buildOpenParams: (
    overrideCreateIfMissing?: boolean,
  ) => EngineOpenDocumentSessionInput;
  readonly ctx: EngineDocumentOpsContext;
  readonly editOptions?: DocumentMutationOptions | undefined;
  readonly getRuntime: () => DocumentsRuntime;
  readonly isSessionOpen: () => boolean;
  readonly kind: Exclude<StoredDocumentKind, "note">;
  readonly patch: DocumentStructuredFieldPatch;
  readonly setInitialDocumentKind: (kind: StoredDocumentKind) => void;
}): Promise<void> {
  const {
    buildOpenParams,
    ctx,
    editOptions,
    getRuntime,
    isSessionOpen,
    kind,
    patch,
    setInitialDocumentKind,
  } = input;
  if (editOptions?.stillCurrent && !editOptions.stillCurrent()) return;
  if (!isSessionOpen()) setInitialDocumentKind(kind);
  const normalized = normalizeStructuredFieldPatch(patch);
  const ready = await ctx.ensureInitialized();
  if (!ready || !ctx.getSnapshot().canWrite) return;
  if (editOptions?.stillCurrent && !editOptions.stillCurrent()) return;
  if (ctx.getSnapshot().documentKind !== kind) {
    await upgradeEngineDocumentKindAndReopen({
      buildOpenParams,
      ctx,
      kind,
      normalizedPatch: normalized,
      runtime: getRuntime(),
      setInitialDocumentKind,
    });
    return;
  }
  await ctx.applyEdit(
    { kind: "patchFields", patch: normalized },
    {
      commitMode: editOptions?.deferRemoteSync
        ? "deferRemoteSync"
        : "immediate",
      stillCurrent: editOptions?.stillCurrent,
    },
  );
}

export function createEngineDocumentStoreMethods(input: {
  readonly buildOpenParams: (
    overrideCreateIfMissing?: boolean,
  ) => EngineOpenDocumentSessionInput;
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
      enqueue(async () => {
        const rowId = crypto.randomUUID();
        const userId = userIdOf();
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
      }),
    attachFiles(files) {
      void enqueue(() => runEngineAttachFiles(ctx, files));
    },
    checkHeldAttachments: () => runEngineCheckHeldAttachments(ctx),
    discardLocalState: async () => false,
    relink: (relinkInput) =>
      enqueue(() => runEngineRelinkDocument(ctx, relinkInput)),
    removeAttachment(slotId) {
      void enqueue(async () => {
        await ctx.applyEdit({ kind: "removeAttachments", slotIds: [slotId] });
      });
    },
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
      void requestEngineDocumentSync(ctx, true);
    },
    requestRemoteSyncAndWait: () => requestEngineDocumentSync(ctx, true),
    requestSync() {
      void requestEngineDocumentSync(ctx, false);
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
    setStructuredFields: (kind, patch, editOptions) =>
      enqueue(() =>
        runEngineSetStructuredFields({
          buildOpenParams: input.buildOpenParams,
          ctx,
          editOptions,
          getRuntime,
          isSessionOpen: input.isSessionOpen,
          kind,
          patch,
          setInitialDocumentKind: input.setInitialDocumentKind,
        }),
      ),
    setText: (value) =>
      enqueue(async () => {
        await ctx.applyEdit({ kind: "setText", text: value });
      }),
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
