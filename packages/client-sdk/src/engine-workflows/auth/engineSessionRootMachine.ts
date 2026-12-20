/** What the page wants to know; the same object tags the answer. */
export interface SessionRootQuestion {
  readonly organizationId: string | null;
  /** Set when the organization has to be the user's own. */
  readonly ownerUserId: string | null;
  readonly signingFingerprint: string;
  readonly userId: string | null;
}

export type SessionRootReaderState =
  | { readonly status: "idle" }
  /** `stale` when the question or the database changed during the read. */
  | {
      readonly status: "reading";
      readonly question: SessionRootQuestion;
      readonly stale: boolean;
    }
  /** The answer goes into the session, which reports that change itself. */
  | {
      readonly status: "committing";
      readonly question: SessionRootQuestion;
      readonly stale: boolean;
    }
  | { readonly status: "stopped" };

export type SessionRootReaderEvent =
  /** The session or the engine's folders changed; null without an identity. */
  | {
      readonly type: "changed";
      readonly question: SessionRootQuestion | null;
    }
  /** An answer that still counts arrived. */
  | { readonly type: "answered"; readonly question: SessionRootQuestion }
  /** The read ended, with or without an answer. */
  | {
      readonly type: "read";
      readonly question: SessionRootQuestion;
      readonly next: SessionRootQuestion | null;
    }
  | { readonly type: "stopped" };

const IDLE: SessionRootReaderState = { status: "idle" };

function startReading(
  question: SessionRootQuestion | null,
): SessionRootReaderState {
  return question ? { question, stale: false, status: "reading" } : IDLE;
}

/**
 * Pure transition of the reader that asks the engine for the session's root.
 * One read runs at a time; changes during a read lead to exactly one more.
 */
export function transitionSessionRootReader(
  state: SessionRootReaderState,
  event: SessionRootReaderEvent,
): SessionRootReaderState {
  if (state.status === "stopped") return state;
  switch (event.type) {
    case "stopped":
      return { status: "stopped" };
    case "changed":
      if (state.status === "idle") return startReading(event.question);
      return state.stale ? state : { ...state, stale: true };
    case "answered":
      return state.status === "reading" && state.question === event.question
        ? { ...state, status: "committing" }
        : state;
    case "read":
      if (state.status === "idle" || state.question !== event.question)
        return state;
      return state.stale ? startReading(event.next) : IDLE;
  }
}
