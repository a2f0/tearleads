import { ApiClient } from "@tearleads/api-client";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import { createDocumentProjectorRegistry } from "../../data/documents/documentKindRegistry";
import { createDomainScope } from "../../data/shared/domainScope";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
import { localAttachmentStorageKey } from "./engineDocumentStoreHelpers";

type StoredDocument = Pick<
  EngineDocumentSessionSnapshot,
  | "attachments"
  | "canWrite"
  | "documentId"
  | "documentKind"
  | "icon"
  | "rows"
  | "structuredFields"
  | "text"
>;
type EditCommand = Extract<
  EngineClientCommand,
  { readonly method: "applyDocumentSessionEdit" }
>;
type SaveCommand = Extract<
  EngineClientCommand,
  { readonly method: "saveDocument" }
>;
type RestoreCommand = Extract<
  EngineClientCommand,
  { readonly method: "restoreDocumentContent" }
>;
type RelinkCommand = Extract<
  EngineClientCommand,
  { readonly method: "relinkDocument" }
>;
type Edit = Extract<EditCommand["params"], { readonly edit: unknown }>["edit"];

const EMPTY: StoredDocument = {
  attachments: [],
  canWrite: true,
  documentId: null,
  documentKind: "note",
  icon: null,
  rows: [],
  structuredFields: {},
  text: "",
};

const UNDATED = {
  createdAt: null,
  createdBy: null,
  updatedAt: null,
  updatedBy: null,
};

function applied(document: StoredDocument, edit: Edit): StoredDocument {
  switch (edit.kind) {
    case "setText":
      return { ...document, text: edit.text };
    case "patchFields": {
      const structuredFields = { ...document.structuredFields };
      for (const [key, value] of Object.entries(edit.patch)) {
        if (value === null) delete structuredFields[key];
        else structuredFields[key] = value;
      }
      return { ...document, structuredFields };
    }
    case "upsertRow": {
      const others = document.rows.filter((row) => row.id !== edit.rowId);
      const held = document.rows.find((row) => row.id === edit.rowId);
      const fields = { ...held?.fields, ...edit.fields };
      const row = { ...UNDATED, fields, id: edit.rowId };
      return { ...document, rows: [...others, row] };
    }
    default:
      throw new Error(`The fake engine knows no ${edit.kind}.`);
  }
}

/**
 * An engine whose documents are on disk and whose open sessions are only in
 * memory, so that a new one knows the documents and none of the sessions.
 */
export class ReplaceableEngine {
  readonly blobs = new Map<string, Uint8Array>();
  /** If set, `readBlob` rejects with this error. */
  blobReadError: Error | null = null;
  readonly disk = new Map<string, StoredDocument>();
  readonly edits: Edit[] = [];
  readonly openings: boolean[] = [];
  /** How many of the next openings find no engine. */
  lostOpenings = 0;
  /** What happens to the next edits, one each: the default is to store them. */
  readonly nextEdits: Array<
    "lost-after" | "lost-before" | "part-missing" | "refused"
  > = [];
  /** What happens to the next commands that are one step: they are done. */
  readonly nextSteps: Array<
    "lost-after" | "lost-before" | "stopped-after" | "stopped-before"
  > = [];
  /** Every such command that arrived. */
  readonly steps: string[] = [];
  /** The folder of each document that was moved. */
  readonly folders = new Map<string, string>();
  /** All linked folders of a document when explicitly seeded or relinked. */
  readonly linkedFolders = new Map<string, string[]>();
  /** Runs after a document was opened, before its first edit arrives. */
  onOpened: () => void = () => undefined;
  /** Runs after each one-step command loses its engine. */
  onStepLost: (method: string) => void = () => undefined;
  /** No engine answers while this is false. */
  isRunning = true;
  private freshRowSeq = 0;
  private readonly restartListeners = new Set<() => void>();
  private sessions = new Set<string>();

  readonly client: EngineClient = {
    close: async () => undefined,
    deleteDatabase: async () => undefined,
    dispatch: (command) => this.dispatch(command),
    getRevisions: async () => [],
    getSnapshot: (slice) => ({
      error: null,
      revision: null,
      slice,
      state: null,
      status: "loading",
    }),
    onEngineRestart: (listener) => {
      this.restartListeners.add(listener);
      return () => {
        this.restartListeners.delete(listener);
      };
    },
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    refreshSlice: async () => {
      throw new Error("not used");
    },
    subscribe: () => () => undefined,
    terminateNow: () => undefined,
  };

  store(localId: string, document: Partial<StoredDocument>): void {
    const held = this.disk.get(localId) ?? EMPTY;
    this.disk.set(localId, { ...held, ...document });
  }

  text(localId: string): string | undefined {
    return this.disk.get(localId)?.text;
  }

  /** The engine forgets its sessions, and nobody is told. */
  forgetSessions(): void {
    this.sessions = new Set();
  }

  /** Another engine takes over. It opens the same disk. */
  replace(): void {
    this.forgetSessions();
    this.isRunning = true;
    for (const listener of [...this.restartListeners]) listener();
  }

  private async dispatch(
    command: EngineClientCommand,
  ): Promise<EngineClientCommandResult> {
    await Promise.resolve();
    if (command.method === "syncStatus") throw new Error("not signed in");
    if (!this.isRunning) throw new EngineLostError("No engine answered.");
    switch (command.method) {
      case "openDocumentSession":
        return this.open(command.params);
      case "applyDocumentSessionEdit":
        return this.edit(command.params);
      case "saveDocument":
        return this.step(command.method, () => this.save(command.params));
      case "restoreDocumentContent":
        return this.step(command.method, () => this.restore(command.params));
      case "relinkDocument":
        return this.step(command.method, () => this.relink(command.params));
      case "loadDocumentSummary":
        return this.summary(command.localId);
      case "listDocumentContainerLinks":
        return {
          containerIds: this.linkedFolders.get(command.localId) ?? [],
          kind: "documentContainerLinks",
        };
      case "readBlob":
        if (this.blobReadError) throw this.blobReadError;
        return {
          bytes: this.blobs.get(command.storageKey) ?? null,
          kind: "blobRead",
        };
      case "closeDocumentSession": {
        const closed = this.sessions.delete(command.localId);
        return {
          kind: "documentSessionClosed",
          result: {
            closed,
            discardedUnsavedEdits: false,
            localId: command.localId,
          },
        };
      }
      default:
        throw new Error(`The fake engine knows no ${command.method}.`);
    }
  }

  private open(params: {
    readonly createIfMissing?: boolean | undefined;
    readonly localId: string;
  }): EngineClientCommandResult {
    this.openings.push(params.createIfMissing !== false);
    if (this.lostOpenings > 0) {
      this.lostOpenings -= 1;
      throw new EngineLostError("The engine stopped.");
    }
    if (!this.disk.has(params.localId)) {
      if (params.createIfMissing === false) {
        throw new Error("[NOT_FOUND] [not_found] document not found");
      }
      this.disk.set(params.localId, EMPTY);
    }
    this.sessions.add(params.localId);
    const answer = this.answer(params.localId);
    this.onOpened();
    return answer;
  }

  private step(
    method: string,
    run: () => EngineClientCommandResult,
  ): EngineClientCommandResult {
    this.steps.push(method);
    const fate = this.nextSteps.shift();
    const ran = fate !== "lost-before" && fate !== "stopped-before";
    const result = ran ? run() : null;
    if (result && !fate) return result;
    this.forgetSessions();
    if (fate === "stopped-after" || fate === "stopped-before") {
      this.isRunning = false;
    }
    this.onStepLost(method);
    throw new EngineLostError("The engine stopped.");
  }

  private restore(params: RestoreCommand["params"]): EngineClientCommandResult {
    const { content, localId } = params;
    if (!content) throw new Error("only explicit restore is known");
    const held = this.disk.get(localId) ?? EMPTY;
    const survivingIds = new Set(held.rows.map((row) => row.id));
    const rows = (content.rows ?? []).map((row) => ({
      ...UNDATED,
      fields: { ...row.fields },
      id: survivingIds.has(row.id)
        ? row.id
        : `restored-row-${++this.freshRowSeq}`,
    }));
    const attachments = this.restoreAttachments(
      held.attachments,
      content.attachments,
    );
    const structuredFields =
      held.documentKind === DEFAULT_DOCUMENT_KIND
        ? held.structuredFields
        : { ...content.structuredFields };
    this.store(localId, {
      attachments,
      rows,
      structuredFields,
      text: content.text,
    });
    return {
      kind: "documentContentRestored",
      result: {
        calendarChanged: false,
        changed: true,
        contactChanged: false,
        documentId: null,
        localId,
        queuedUpdateId: null,
        versionVector: "{}",
      },
    };
  }

  private restoreAttachments(
    live: StoredDocument["attachments"],
    targets: NonNullable<RestoreCommand["params"]["content"]>["attachments"],
  ): StoredDocument["attachments"] {
    if (!targets) return live;
    const next = [...live];
    for (const target of targets) {
      const index = next.findIndex((entry) => entry.slotId === target.slotId);
      if (index === -1) {
        next.push({
          ...target,
          mimeType: target.mimeType ?? null,
          storageKey: null,
        });
        continue;
      }
      const current = next[index];
      if (!current || current.contentSha256 === target.contentSha256) continue;
      const key = localAttachmentStorageKey(target.contentSha256);
      const bytes = this.blobs.get(key);
      if (bytes && sha256Hex(bytes) === target.contentSha256) {
        next[index] = {
          ...target,
          byteLength: bytes.byteLength,
          mimeType: target.mimeType ?? null,
          storageKey: key,
        };
      }
    }
    return next;
  }

  private relink(params: RelinkCommand["params"]): EngineClientCommandResult {
    const { localId, targetContainerId } = params;
    if (!localId) throw new Error("relink requires localId");
    const containerId = targetContainerId ?? "c-1";
    const documentId =
      this.disk.get(localId)?.documentId ?? params.documentId ?? null;
    this.folders.set(localId, containerId);
    if (documentId !== null) {
      this.linkedFolders.set(documentId, [containerId]);
    } else {
      // Matches Rust write_relink_projections clearing localId links when unsynced.
      this.linkedFolders.set(localId, []);
    }
    return {
      kind: "documentRelinked",
      result: {
        changed: true,
        documentId,
        intentEnqueued: false,
        linkedContainerIds: [containerId],
        localId,
        primaryContainerId: containerId,
      },
    };
  }

  private summary(localId: string): EngineClientCommandResult {
    const held = this.disk.get(localId);
    const documentId = held?.documentId ?? null;
    const linkedPrimary =
      documentId !== null ? this.linkedFolders.get(documentId)?.[0] : undefined;
    return {
      document: {
        containerId: this.folders.get(localId) ?? linkedPrimary ?? "c-1",
        documentId,
        documentKind: held?.documentKind ?? "note",
        localId,
        title: this.text(localId) ?? "",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      kind: "documentSummary",
    };
  }

  private save(params: SaveCommand["params"]): EngineClientCommandResult {
    const { documentKind = "note", fields = {}, localId, text = "" } = params;
    if (this.nextEdits[0] === "refused") {
      this.nextEdits.shift();
      throw new Error("[INTERNAL] [repo_error] disk full");
    }
    const patch = { kind: "patchFields", patch: fields } as const;
    this.store(localId, {
      ...applied({ ...EMPTY, documentKind }, patch),
      text,
    });
    return {
      kind: "documentSaved",
      result: {
        calendarChanged: false,
        calendarItemCount: 0,
        contactChanged: false,
        contactProjected: false,
        documentKind,
        localId,
        queuedUpdateId: "update-1",
        searchIndexed: false,
        snapshotEndVersion: "{}",
        title: text,
      },
    };
  }

  private edit(params: EditCommand["params"]): EngineClientCommandResult {
    const { localId } = params;
    if (!this.sessions.has(localId)) {
      throw new Error(
        `[INVALID_ARGUMENT] [session_not_open] no open session for ${localId}`,
      );
    }
    const document = this.disk.get(localId);
    if (!document)
      throw new Error("[NOT_FOUND] [not_found] document not found");
    if (!("edit" in params)) throw new Error("only edits are known");
    const fate = this.nextEdits.shift();
    if (fate === "refused")
      throw new Error("[INTERNAL] [repo_error] disk full");
    // The document is there, and something that the edit names is not.
    if (fate === "part-missing")
      throw new Error("[NOT_FOUND] [not_found] blob not found");
    if (fate !== "lost-before") {
      this.edits.push(params.edit);
      this.disk.set(localId, applied(document, params.edit));
    }
    if (fate) {
      this.sessions = new Set();
      throw new EngineLostError("The engine stopped.");
    }
    return this.answer(localId);
  }

  private answer(localId: string): EngineClientCommandResult {
    const document = this.disk.get(localId) ?? EMPTY;
    return {
      kind: "documentSessionSnapshot",
      snapshot: {
        ...document,
        calendarChanged: false,
        contactChanged: false,
        containerId: "c-1",
        deferInitialUpdate: false,
        effectiveAccessLevel: document.canWrite ? "admin" : "read",
        fieldValidationIssues: [],
        hasPendingLocalWrites: false,
        localId,
        pendingBaseVersion: "{}",
        queuedUpdateId: null,
        relinkedElsewhere: false,
        seedTag: null,
        title: document.text,
        unsavedLocalEdits: false,
        versionVector: "{}",
        writeAccess: document.canWrite ? "writable" : "read_only",
      },
    };
  }
}

/** What a signed-out page gives its document stores. */
export function makeDocumentsRuntime(): DocumentsRuntime {
  const ignore = () => undefined;
  return {
    apiClient: new ApiClient("https://api.test"),
    auth: { isAuthenticated: false, organizationId: "org-1", userId: "user-1" },
    crypto: {
      encapsulationKeyPair: null,
      signingFingerprint: "fp-1",
      signingKeyPair: null,
    },
    infra: {
      blobStore: createMemoryBlobStore(),
      dbStatus: "ready",
      documentProjectors: createDocumentProjectorRegistry(),
      execSql: async () => [],
    },
    state: {
      containerId: "c-1",
      domainScope: createDomainScope(),
      events: [],
      online: false,
    },
    util: {
      log: ignore,
      logError: ignore,
      reportSecurityIncident: async () => undefined,
    },
  };
}
