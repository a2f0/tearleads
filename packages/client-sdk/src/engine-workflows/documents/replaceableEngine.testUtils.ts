import { ApiClient } from "@tearleads/api-client";
import type { EngineLocalIntentSummary } from "@tearleads/core/engine-wasm";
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
import {
  applyFakeEdit,
  applyFakeRestore,
  checkFakeFiles,
  type Edit,
  type EditCommand,
  EMPTY_STORED_DOCUMENT,
  type RelinkCommand,
  type RestoreCommand,
  type SaveCommand,
  type StoredDocument,
} from "./replaceableEngineDoc.testUtils";

/**
 * An engine whose documents are on disk and whose open sessions are only in
 * memory, so that a new one knows the documents and none of the sessions.
 */
export class ReplaceableEngine {
  readonly blobs = new Map<string, Uint8Array>();
  /** Whether no file can be opened. */
  /** What became of every file, if not what the disk says. */
  fileState:
    | { readonly state: "unreadable" }
    | { readonly state: "held"; readonly storageKey: string }
    | null = null;
  readonly disk = new Map<string, StoredDocument>();
  readonly edits: Edit[] = [];
  readonly openings: boolean[] = [];
  /** What happens to the next creations, one each: the default is to do them. */
  readonly nextCreations: Array<"lost-after" | "lost-before" | "refused"> = [];
  readonly saves: SaveCommand["params"][] = [];
  /** The folder that every document is in, if any. */
  folder: string | null = "c-1";
  /** The folder that each opening named. */
  readonly openedIn: Array<string | null | undefined> = [];
  /** How many of the next openings find no engine. */
  lostOpenings = 0;
  /** Runs when a document was looked for and is not there. */
  onMissing: () => void = () => undefined;
  /** How many of the next openings are refused. */
  refusedOpenings = 0;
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
  /** Parked placement intents keyed by localId or documentId, cleared on relink. */
  readonly parkedIntents = new Map<string, EngineLocalIntentSummary>();
  /**
   * When true, `saveDocument` mirrors real Rust `save_document_core`: it keeps
   * an existing document's kind while writing raw Loro fields, and session
   * snapshots project `{}` for `"note"` while `readDocument` returns raw fields.
   */
  preservesExistingKind = false;
  /** Runs after a document was opened, before its first edit arrives. */
  onOpened: () => void = () => undefined;
  /** Runs after each one-step command loses its engine. */
  onStepLost: (method: string) => void = () => undefined;
  /** No engine answers while this is false. */
  isRunning = true;
  /** Edits that were made for an older version of their document. */
  overtaken = 0;
  private freshRowSeq = 0;
  private readonly restartListeners = new Set<() => void>();
  private readonly versions = new Map<string, number>();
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
    this.write(localId, {
      ...(this.disk.get(localId) ?? EMPTY_STORED_DOCUMENT),
      ...document,
    });
  }

  private write(localId: string, document: StoredDocument): void {
    this.disk.set(localId, document);
    this.versions.set(localId, (this.versions.get(localId) ?? 0) + 1);
  }

  private version(localId: string): string {
    return `v${this.versions.get(localId) ?? 0}`;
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
      case "readDocument":
        return this.read(command.localId);
      case "loadDocumentSummary":
        return this.summary(command.localId);
      case "listDocumentContainerLinks":
        return {
          containerIds: this.linkedFolders.get(command.localId) ?? [],
          kind: "documentContainerLinks",
        };
      case "listLocalIntents":
        return {
          intents: [...this.parkedIntents.values()],
          kind: "localIntents",
        };
      case "checkDocumentFiles": {
        const { fileState } = this;
        const files = fileState
          ? command.files.map(({ slotId }) => ({ slotId, ...fileState }))
          : checkFakeFiles(this.blobs, command.files);
        return { files, kind: "documentFilesChecked" };
      }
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
    readonly containerId?: string | null | undefined;
    readonly createIfMissing?: boolean | undefined;
    readonly initialText?: string | undefined;
    readonly localId: string;
  }): EngineClientCommandResult {
    this.openings.push(params.createIfMissing !== false);
    this.openedIn.push(params.containerId);
    if (this.lostOpenings > 0) {
      this.lostOpenings -= 1;
      throw new EngineLostError("The engine stopped.");
    }
    if (this.refusedOpenings > 0) {
      this.refusedOpenings -= 1;
      throw new Error("[INTERNAL] [repo_error] disk failure");
    }
    if (!this.disk.has(params.localId)) {
      if (params.createIfMissing === false) {
        this.onMissing();
        throw new Error("[NOT_FOUND] [not_found] document not found");
      }
      return this.create(params.localId, params.initialText ?? "");
    }
    this.sessions.add(params.localId);
    const answer = this.answer(params.localId);
    this.onOpened();
    return answer;
  }

  private create(localId: string, text: string): EngineClientCommandResult {
    const fate = this.nextCreations.shift();
    if (fate === "refused")
      throw new Error("[INTERNAL] [repo_error] disk full");
    if (fate !== "lost-before") {
      this.write(localId, { ...EMPTY_STORED_DOCUMENT, text });
    }
    if (fate) throw new EngineLostError("The engine stopped.");
    this.sessions.add(localId);
    const answer = this.answer(localId, { created: true });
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
    const held = this.disk.get(localId) ?? EMPTY_STORED_DOCUMENT;
    this.store(
      localId,
      applyFakeRestore(
        held,
        content,
        this.blobs,
        () => `restored-row-${++this.freshRowSeq}`,
      ),
    );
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

  private read(localId: string): EngineClientCommandResult {
    const held = this.disk.get(localId);
    if (!held) throw new Error("[NOT_FOUND] [not_found] document not found");
    return {
      document: {
        attachments: held.attachments.map(
          ({ byteLength, contentSha256, mimeType, name, slotId }) => ({
            byteLength,
            contentSha256,
            mimeType,
            name,
            slotId,
          }),
        ),
        documentKind: held.documentKind,
        fields: { ...held.structuredFields },
        localId,
        rows: held.rows,
        text: held.text,
        versionVector: "{}",
      },
      kind: "documentRead",
    };
  }

  private relink(params: RelinkCommand["params"]): EngineClientCommandResult {
    const { localId, targetContainerId } = params;
    if (!localId) throw new Error("relink requires localId");
    const containerId = targetContainerId ?? "c-1";
    const documentId =
      this.disk.get(localId)?.documentId ?? params.documentId ?? null;
    this.folders.set(localId, containerId);
    this.parkedIntents.delete(localId);
    if (documentId !== null) {
      this.linkedFolders.set(documentId, [containerId]);
      this.parkedIntents.delete(documentId);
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
    this.saves.push(params);
    if (this.nextEdits[0] === "refused") {
      this.nextEdits.shift();
      throw new Error("[INTERNAL] [repo_error] disk full");
    }
    const existing = this.disk.get(localId);
    const storedKind =
      this.preservesExistingKind && existing
        ? existing.documentKind
        : documentKind;
    const base = existing ?? EMPTY_STORED_DOCUMENT;
    const patch = { kind: "patchFields", patch: fields } as const;
    this.store(localId, {
      ...applyFakeEdit({ ...base, documentKind: storedKind }, patch),
      text,
    });
    return {
      kind: "documentSaved",
      result: {
        calendarChanged: false,
        calendarItemCount: 0,
        contactChanged: false,
        contactProjected: false,
        documentKind: storedKind,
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
    const { baseVersion } = params;
    if (baseVersion !== undefined && baseVersion !== this.version(localId)) {
      this.overtaken += 1;
      return this.answer(localId, { overtaken: true });
    }
    const fate = this.nextEdits.shift();
    if (fate === "refused")
      throw new Error("[INTERNAL] [repo_error] disk full");
    // The document is there, and something that the edit names is not.
    if (fate === "part-missing")
      throw new Error("[NOT_FOUND] [not_found] blob not found");
    if (fate !== "lost-before") {
      this.edits.push(params.edit);
      this.write(localId, applyFakeEdit(document, params.edit));
    }
    if (fate) {
      this.sessions = new Set();
      throw new EngineLostError("The engine stopped.");
    }
    return this.answer(localId);
  }

  private answer(
    localId: string,
    more: { readonly created?: true; readonly overtaken?: true } = {},
  ): EngineClientCommandResult {
    const document = this.disk.get(localId) ?? EMPTY_STORED_DOCUMENT;
    const structuredFields =
      this.preservesExistingKind &&
      document.documentKind === DEFAULT_DOCUMENT_KIND
        ? {}
        : document.structuredFields;
    return {
      kind: "documentSessionSnapshot",
      snapshot: {
        ...document,
        calendarChanged: false,
        contactChanged: false,
        containerId: this.folder,
        deferInitialUpdate: false,
        effectiveAccessLevel: document.canWrite ? "admin" : "read",
        fieldValidationIssues: [],
        hasPendingLocalWrites: false,
        localId,
        ...more,
        pendingBaseVersion: "{}",
        queuedUpdateId: null,
        relinkedElsewhere: false,
        seedTag: null,
        structuredFields,
        title: document.text,
        unsavedLocalEdits: false,
        versionVector: this.version(localId),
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
