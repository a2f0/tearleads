/** What the page wants to know; the same object tags the answer. */
export interface SessionRootQuestion {
  readonly organizationId: string | null;
  /** Set when the organization has to be the user's own. */
  readonly ownerUserId: string | null;
  /**
   * Base64 ML-DSA-87 root signing public key of the unlocked local identity
   * when querying without an active organization, enabling offline verification
   * of a restored backup's signed personal-root creation proof.
   */
  readonly rootSigningPublicKey: string | null;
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
  /** Waits out another tab's SQLite lock before asking the engine again. */
  | {
      readonly status: "waitingBusy";
      readonly question: SessionRootQuestion;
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
  /** The read hit a transient busy lock and should retry after a pause. */
  | {
      readonly type: "busy";
      readonly question: SessionRootQuestion;
      readonly next: SessionRootQuestion | null;
    }
  /** The busy pause finished; start reading the current question. */
  | {
      readonly type: "busyPauseEnded";
      readonly question: SessionRootQuestion;
      readonly next: SessionRootQuestion | null;
    }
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

function finishReading(
  state: SessionRootReaderState,
  question: SessionRootQuestion,
  next: SessionRootQuestion | null,
  onFresh: SessionRootReaderState,
): SessionRootReaderState {
  if (
    (state.status !== "reading" && state.status !== "committing") ||
    state.question !== question
  )
    return state;
  return state.stale ? startReading(next) : onFresh;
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
      if (state.status === "idle" || state.status === "waitingBusy")
        return startReading(event.question);
      return state.stale ? state : { ...state, stale: true };
    case "answered":
      return state.status === "reading" && state.question === event.question
        ? { ...state, status: "committing" }
        : state;
    case "busy":
      if (state.status !== "reading") return state;
      return finishReading(state, event.question, event.next, {
        question: event.question,
        status: "waitingBusy",
      });
    case "busyPauseEnded":
      return state.status === "waitingBusy" && state.question === event.question
        ? startReading(event.next)
        : state;
    case "read":
      return finishReading(state, event.question, event.next, IDLE);
  }
}
