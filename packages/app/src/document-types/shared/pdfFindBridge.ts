// Mirrors pdfjs-dist `FindState` numeric constants without importing the heavy
// pdf_viewer runtime bundle into pure tests.
export const PDF_FIND_STATE = {
  FOUND: 0,
  NOT_FOUND: 1,
  PENDING: 3,
  WRAPPED: 2,
} as const;

export interface PdfFindEventBus {
  dispatch: (eventName: string, data: Record<string, unknown>) => void;
  off: (eventName: string, listener: (event: unknown) => void) => void;
  on: (eventName: string, listener: (event: unknown) => void) => void;
}

export type PdfFindCommand =
  | { readonly type: "close" }
  | {
      readonly findPrevious?: boolean | undefined;
      readonly matchCase: boolean;
      readonly query: string;
      readonly type: "again" | "casesensitivitychange" | "search";
    };

export interface PdfFindMatchesUpdate {
  readonly activeIndex: number;
  readonly matchCount: number;
  readonly pending: boolean;
  readonly rawQuery: string | null;
}

function readNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Dispatch a find command into pdfjs-dist's `PDFFindController` via its
 * `EventBus`.
 */
export function dispatchPdfFindCommand(
  eventBus: PdfFindEventBus,
  command: PdfFindCommand,
): void {
  if (command.type === "close") {
    eventBus.dispatch("findbarclose", { source: null });
    return;
  }
  eventBus.dispatch("find", {
    caseSensitive: command.matchCase,
    entireWord: false,
    findPrevious: command.findPrevious === true,
    highlightAll: true,
    phraseSearch: true,
    query: command.query,
    source: null,
    type: command.type === "search" ? "" : command.type,
  });
}

function readObjectProperty(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

/**
 * Parse `updatefindmatchescount` or `updatefindcontrolstate` events emitted by
 * `PDFFindController` into 0-based indices for `documentFindMachine`.
 */
export function parsePdfFindMatchesUpdate(
  rawEvent: unknown,
): PdfFindMatchesUpdate | null {
  if (typeof rawEvent !== "object" || rawEvent === null) {
    return null;
  }
  const stateValue = readObjectProperty(rawEvent, "state");
  const pending = stateValue === PDF_FIND_STATE.PENDING;
  const matchesCountValue = readObjectProperty(rawEvent, "matchesCount");
  const matchesCountObject =
    typeof matchesCountValue === "object" && matchesCountValue !== null
      ? matchesCountValue
      : null;
  const total = readNonNegativeInt(
    matchesCountObject
      ? readObjectProperty(matchesCountObject, "total")
      : undefined,
  );
  const current = readNonNegativeInt(
    matchesCountObject
      ? readObjectProperty(matchesCountObject, "current")
      : undefined,
  );
  const activeIndex =
    total > 0 ? Math.min(Math.max(current - 1, 0), total - 1) : -1;
  const rawQueryValue = readObjectProperty(rawEvent, "rawQuery");
  const rawQuery = typeof rawQueryValue === "string" ? rawQueryValue : null;

  return {
    activeIndex,
    matchCount: total,
    pending,
    rawQuery,
  };
}
