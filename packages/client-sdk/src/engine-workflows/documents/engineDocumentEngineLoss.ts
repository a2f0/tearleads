import type { EngineLocalIntentSummary } from "@tearleads/core/engine-wasm";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { EngineClient } from "../../engine";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import { MAX_EDIT_ATTEMPTS } from "./engineDocumentEditRecovery";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";
import type { EngineDocumentFieldPatch } from "./engineDocumentTypedFields";

export const FIRST_ENGINE_WAIT_MS = 250;
export const MAX_ENGINE_WAIT_MS = 8_000;

/** Waits for another engine to take over, or for `delayMs`. */
export function waitForEngine(
  client: EngineClient,
  delayMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | undefined;
    const done = () => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    unsubscribe = client.onEngineRestart?.(done);
  });
}

type DoneCheck<T> =
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "cancelled" | "pending" };

function isStillCurrent(stillCurrent?: (() => boolean) | undefined): boolean {
  return !stillCurrent || stillCurrent();
}

/**
 * Asks `findDone` until an engine answers, waiting between lost engines without
 * burning a command attempt while the coordinator is still restarting.
 */
async function checkDoneAcrossEngineLoss<T>(input: {
  readonly client: EngineClient;
  readonly findDone: () => Promise<T | null>;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<DoneCheck<T>> {
  let delayMs = FIRST_ENGINE_WAIT_MS;
  for (;;) {
    if (!isStillCurrent(input.stillCurrent)) {
      return { kind: "cancelled" };
    }
    try {
      const done = await input.findDone();
      return done !== null
        ? { kind: "done", value: done }
        : { kind: "pending" };
    } catch (error) {
      if (!isEngineLostError(error)) throw error;
      if (!isStillCurrent(input.stillCurrent)) {
        return { kind: "cancelled" };
      }
      await waitForEngine(input.client, delayMs);
      delayMs = Math.min(delayMs * 2, MAX_ENGINE_WAIT_MS);
    }
  }
}

/**
 * Runs a command that the engine carries out in one step. If the engine is lost
 * meanwhile, waits for the next engine to answer `findDone`, and only if the
 * step was not taken is the command sent again. Null: nobody wants it any more.
 */
export async function runAcrossEngineLoss<T>(input: {
  readonly client: EngineClient;
  /** The command's result if its effect is in the database, or null. */
  readonly findDone: () => Promise<T | null>;
  readonly run: () => Promise<T>;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<T | null> {
  for (let attempt = 1; ; attempt += 1) {
    const check =
      attempt === 1
        ? ({ kind: "pending" } as const)
        : await checkDoneAcrossEngineLoss(input);
    if (check.kind === "done") return check.value;
    if (check.kind === "cancelled" || !isStillCurrent(input.stillCurrent)) {
      return null;
    }
    try {
      return await input.run();
    } catch (error) {
      if (attempt >= MAX_EDIT_ATTEMPTS || !isEngineLostError(error)) {
        throw error;
      }
    }
  }
}

function hasParkedPlacementIntent(
  intents: ReadonlyArray<EngineLocalIntentSummary>,
  localId: string,
  documentId: string,
): boolean {
  return intents.some((intent) => {
    if (intent.lane !== "document.placement") return false;
    if (intent.localId !== localId && intent.subjectId !== documentId) {
      return false;
    }
    if (intent.syncStatus === "pending" || intent.syncStatus === "synced") {
      return false;
    }
    return (
      intent.syncStatus === "denied" ||
      intent.syncStatus === "unavailable" ||
      intent.failureCode !== null ||
      intent.lastError !== null
    );
  });
}

interface RelinkedDocument {
  readonly containerId: string | null;
  readonly summary?: DocumentSummary | undefined;
}

async function findRelinkedDocument(
  client: EngineClient,
  localId: string,
  containerId: string,
): Promise<RelinkedDocument | null> {
  const summary = await loadEngineDocumentSummary(client, localId);
  if (summary?.containerId !== containerId) return null;
  const links = await client.dispatch({
    localId: summary.documentId ?? localId,
    method: "listDocumentContainerLinks",
  });
  if (links.kind !== "documentContainerLinks") return null;
  // Synced documents store links under server documentId (`[containerId]`);
  // unsynced documents clear localId links to `[]` in write_relink_projections.
  if (summary.documentId === null) {
    return links.containerIds.length === 0 ? { containerId, summary } : null;
  }
  const hasOnlyTarget =
    links.containerIds.length === 1 && links.containerIds[0] === containerId;
  if (!hasOnlyTarget) return null;
  const intentsRes = await client.dispatch({ method: "listLocalIntents" });
  const parked =
    intentsRes.kind === "localIntents" &&
    hasParkedPlacementIntent(intentsRes.intents, localId, summary.documentId);
  return parked ? null : { containerId, summary };
}

/** Null: nobody wants the move any more. */
export function relinkDocumentAcrossEngineLoss(input: {
  readonly client: EngineClient;
  readonly containerId: string;
  readonly documentId: string | null;
  readonly localId: string;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<RelinkedDocument | null> {
  const { client, containerId, documentId, localId, stillCurrent } = input;
  return runAcrossEngineLoss<RelinkedDocument>({
    client,
    findDone: () => findRelinkedDocument(client, localId, containerId),
    run: async () => {
      const response = await client.dispatch({
        method: "relinkDocument",
        params: {
          ...(documentId ? { documentId } : {}),
          localId,
          replaceLinkedContainers: true,
          targetContainerId: containerId,
        },
      });
      return response.kind === "documentRelinked"
        ? { containerId: response.result.primaryContainerId }
        : { containerId: null };
    },
    stillCurrent,
  });
}

function rawFieldsHoldPatch(
  fields: Readonly<Record<string, unknown>>,
  patch: EngineDocumentFieldPatch,
): boolean {
  return Object.entries(patch).every(([key, value]) =>
    value === null ? !(key in fields) : fields[key] === value,
  );
}

/**
 * Checks via raw `readDocument` whether the document already holds `patch` and
 * `expectedText` before `saveDocument` runs (avoiding projected `"note"` `{}`
 * mismatches on field-clearing patches).
 */
export async function rawDocumentMatchesBeforeSave(input: {
  readonly client: EngineClient;
  readonly expectedText: string;
  readonly localId: string;
  readonly patch: EngineDocumentFieldPatch;
  readonly stillCurrent: () => boolean;
}): Promise<"cancelled" | boolean> {
  const check = await checkDoneAcrossEngineLoss<boolean>({
    client: input.client,
    findDone: async () => {
      try {
        const response = await input.client.dispatch({
          localId: input.localId,
          method: "readDocument",
        });
        if (response.kind !== "documentRead") return false;
        return (
          response.document.text === input.expectedText &&
          rawFieldsHoldPatch(response.document.fields, input.patch)
        );
      } catch (error) {
        if (isEngineLostError(error)) throw error;
        return false;
      }
    },
    stillCurrent: input.stillCurrent,
  });
  return check.kind === "done" ? check.value : "cancelled";
}

/**
 * Checks via `readDocument` whether a lost `saveDocument` already persisted its
 * fields/text on the engine. Real Rust `save_document_core` preserves an
 * existing document's kind while writing raw Loro fields, so reopening the
 * session alone can still report the old kind even when the save landed.
 */
export async function findSavedDocumentUpgrade(input: {
  readonly beforeAlreadyMatched: boolean;
  readonly client: EngineClient;
  readonly expectedKind: string;
  readonly expectedText: string;
  readonly localId: string;
  readonly patch: EngineDocumentFieldPatch;
  readonly stillCurrent: () => boolean;
}): Promise<
  | { readonly actualKind: string; readonly kind: "done" }
  | { readonly kind: "cancelled" | "pending" }
> {
  const check = await checkDoneAcrossEngineLoss<string>({
    client: input.client,
    findDone: async () => {
      const response = await input.client.dispatch({
        localId: input.localId,
        method: "readDocument",
      });
      if (response.kind !== "documentRead") return null;
      const { documentKind, fields, text } = response.document;
      if (!rawFieldsHoldPatch(fields, input.patch)) return null;
      if (documentKind === input.expectedKind) return documentKind;
      if (!input.beforeAlreadyMatched && text === input.expectedText) {
        return documentKind;
      }
      return null;
    },
    stillCurrent: input.stillCurrent,
  });
  if (check.kind === "done") {
    return { actualKind: check.value, kind: "done" };
  }
  return check;
}
