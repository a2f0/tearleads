import {
  type DocumentSummary,
  deriveStableDocumentId,
} from "@tearleads/client-sdk";
import { watchOpenEngineDocumentBlank } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useState } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { ActiveNoteSelection, SelectNoteRoute } from "../types";

/** The ID that the server gives the note with this address. */
function useServerNoteId(missing: ActiveNoteSelection | null): string | null {
  const noteId = missing?.noteId ?? null;
  const [derived, setDerived] = useState<{
    readonly noteId: string;
    readonly serverId: string;
  } | null>(null);
  useEffect(() => {
    if (noteId === null) return undefined;
    let active = true;
    void deriveStableDocumentId(noteId).then((serverId) => {
      if (active) setDerived({ noteId, serverId });
    });
    return () => {
      active = false;
    };
  }, [noteId]);
  if (missing?.documentId) return missing.documentId;
  return derived?.noteId === noteId ? (derived?.serverId ?? null) : null;
}

/**
 * A note from another device is stored here under its server ID, so an address
 * from that device does not name it. This opens the note once it is here, in
 * place of the blank page. If something is typed there already, the page stays,
 * and sync brings the two together.
 */
export function useArrivedNote(input: {
  explicitSelection: ActiveNoteSelection | null;
  notes: ReadonlyArray<DocumentSummary>;
  ready: boolean;
  selectedNoteId: string | null;
  selectNoteRoute: SelectNoteRoute;
  setSelectedNoteId: (noteId: string) => void;
}): void {
  const { explicitSelection, notes, ready, selectedNoteId } = input;
  const { selectNoteRoute, setSelectedNoteId } = input;
  const engineClient = useIdentityEngineClient();
  const isMissing =
    ready &&
    explicitSelection !== null &&
    // After Back, the note that was open before is still shown for a moment.
    explicitSelection.noteId === selectedNoteId &&
    !notes.some((note) => note.id === explicitSelection.noteId);
  const missing = isMissing ? explicitSelection : null;
  const serverId = useServerNoteId(missing);
  const missingId = missing?.noteId ?? null;
  const arrivedId =
    serverId === null || missingId === null
      ? null
      : (notes.find((note) => (note.documentId ?? note.id) === serverId)?.id ??
        null);
  useEffect(() => {
    if (arrivedId === null || missingId === null || !engineClient) {
      return undefined;
    }
    return watchOpenEngineDocumentBlank(engineClient, missingId, () => {
      setSelectedNoteId(arrivedId);
      selectNoteRoute({ noteId: arrivedId }, { replace: true });
    });
  }, [arrivedId, engineClient, missingId, selectNoteRoute, setSelectedNoteId]);
}
