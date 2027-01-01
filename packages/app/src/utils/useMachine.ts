import { type RefObject, useCallback, useRef, useState } from "react";

/**
 * Runs a state machine whose next event may arrive before React has rendered
 * the last one: a second click, or an effect that StrictMode runs twice.
 * `current` holds the state after the last event, `state` the one on screen,
 * and `send` returns the state its event led to.
 *
 * `transition` must be the same function on every render.
 */
export function useMachine<TState, TEvent>(
  initial: TState | (() => TState),
  transition: (state: TState, event: TEvent) => TState,
): {
  readonly current: Readonly<RefObject<TState>>;
  readonly send: (event: TEvent) => TState;
  readonly state: TState;
} {
  const [state, setState] = useState(initial);
  const current = useRef(state);
  const send = useCallback(
    (event: TEvent) => {
      const next = transition(current.current, event);
      current.current = next;
      setState(() => next);
      return next;
    },
    [transition],
  );
  return { current, send, state };
}
