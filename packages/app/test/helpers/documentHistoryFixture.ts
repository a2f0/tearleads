import type {
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryStop,
  DocumentHistoryView,
} from "@tearleads/client-sdk";

/** What a stop that changed nothing says it changed. */
export const NO_HISTORY_CHANGE: DocumentHistoryChange = {
  attachments: { added: [], removed: [], replaced: [] },
  fields: [],
  kindChanged: false,
  rows: { added: [], changed: [], removed: [] },
  text: null,
};

/** A note as one of its past versions shows it. */
export function pastNote(text = "a past version"): DocumentHistoryView {
  return {
    attachments: [],
    documentKind: "note",
    fieldValidationIssues: [],
    rows: [],
    structuredFields: {},
    text,
    title: text,
  };
}

/**
 * A note's history, oldest stop first. A stop is one edit, made a second after
 * the one before, except for what `stops` says of it; its text names it.
 */
export function noteHistory(
  stops: ReadonlyArray<Partial<DocumentHistoryStop>>,
  overrides: Partial<DocumentHistory> = {},
): DocumentHistory {
  return {
    changeAt: () => NO_HISTORY_CHANGE,
    close: () => undefined,
    stops: stops.map((stop, index) => ({
      committedAt: index * 1000,
      endCounter: index + 1,
      index,
      peerId: "1",
      startCounter: index,
      ...stop,
    })),
    versionAt: () => [],
    viewAt: (index) => pastNote(`stop ${index}`),
    ...overrides,
  };
}
