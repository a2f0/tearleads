import type {
  DocumentSummary,
  DomainScope,
  EngineClient,
} from "@tearleads/client-sdk";
import {
  isOpenEngineDocumentBlank,
  readEngineUnstoredDocuments,
  subscribeEngineUnsavedDocuments,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleadsExternalValue } from "../../../providers/sdk/useTearleadsSubscription";
import { createDocumentDraft } from "../../../stores/documents/documentDraft";

/** The blank note that a window shows, for each open database. */
const shownDrafts = new WeakMap<DomainScope, DocumentSummary>();

/** The blank note that another window shows, so that both show the same one. */
function shownDraftOf(
  scope: DomainScope,
  engineClient: EngineClient | null,
): DocumentSummary | null {
  const draft = shownDrafts.get(scope);
  return draft &&
    engineClient &&
    isOpenEngineDocumentBlank(engineClient, draft.id)
    ? draft
    : null;
}

/** The notes with text that is not stored yet, or could not be. */
function useUnstoredNotes(
  engineClient: EngineClient | null,
  draft: DocumentSummary,
  notes: ReadonlyArray<DocumentSummary>,
): ReadonlyArray<DocumentSummary> {
  const subscribe = useCallback(
    (listener: () => void) =>
      engineClient
        ? subscribeEngineUnsavedDocuments(engineClient, listener)
        : () => undefined,
    [engineClient],
  );
  const unstored = useTearleadsExternalValue(subscribe, () =>
    readEngineUnstoredDocuments(engineClient),
  );
  return useMemo(
    () =>
      unstored
        .filter(({ documentKind }) => documentKind === draft.documentKind)
        .filter(({ localId }) => !notes.some((note) => note.id === localId))
        .map(({ localId, ...place }) => ({ ...draft, ...place, id: localId })),
    [draft, notes, unstored],
  );
}

/**
 * The note that is shown when there is none, or none yet. It is only in memory:
 * the first thing written into it stores it, and then the next draft follows.
 */
export function useNotesDraft(input: {
  containerId: string | null;
  notes: ReadonlyArray<DocumentSummary>;
  scope: DomainScope;
}): {
  draft: DocumentSummary;
  takeDraft: () => DocumentSummary;
  unstoredNotes: ReadonlyArray<DocumentSummary>;
} {
  const { containerId, notes, scope } = input;
  const engineClient = useIdentityEngineClient();
  const [held, setHeld] = useState(() => ({
    draft: shownDraftOf(scope, engineClient) ?? createDocumentDraft(),
    scope,
  }));
  let current = held;
  if (
    // An ID of one account must never be used for another one.
    held.scope !== scope ||
    notes.some((note) => note.id === held.draft.id)
  ) {
    current = { draft: createDocumentDraft(), scope };
    setHeld(current);
  }
  const { draft } = current;

  /**
   * The blank note of this window, or a new one if it is not blank any more. A
   * blank page at an address is never taken: a note of another device may
   * belong there, and sync would merge the two.
   */
  const takeDraft = useCallback(() => {
    if (engineClient && isOpenEngineDocumentBlank(engineClient, draft.id)) {
      return draft;
    }
    const next = createDocumentDraft();
    setHeld({ draft: next, scope });
    return next;
  }, [draft, engineClient, scope]);

  return {
    draft: useMemo(() => ({ ...draft, containerId }), [containerId, draft]),
    takeDraft,
    unstoredNotes: useUnstoredNotes(engineClient, draft, notes),
  };
}

/** Lets the next window that opens show the same blank note. */
export function useShownDraft(
  scope: DomainScope,
  draft: DocumentSummary,
  shown: boolean,
): void {
  useEffect(() => {
    if (shown) shownDrafts.set(scope, draft);
  }, [draft, scope, shown]);
}
