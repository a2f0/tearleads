import type { RootRequestOutcome } from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { describeRootFailure, describeThrown } from "../identities/rootDisplay";
import {
  INITIAL_ROOT_REQUEST_STATE,
  type RootRequestEvent,
  type RootRequestState,
  rootRequestTransition,
} from "./rootRequestMachine";

/**
 * Runs `load` on mount, whenever `load` changes, and on refresh. Only the
 * latest request may settle the state: a reply to an earlier one, or one that
 * lands after unmount, is dropped.
 */
export function useRootRequest<Data>(
  load: () => Promise<RootRequestOutcome<Data>>,
) {
  const [state, dispatch] = useReducer(
    (current: RootRequestState<Data>, event: RootRequestEvent<Data>) =>
      rootRequestTransition(current, event),
    INITIAL_ROOT_REQUEST_STATE,
  );
  const sequence = useRef(0);
  const run = useCallback(async () => {
    const started = ++sequence.current;
    dispatch({ type: "requested" });
    let outcome: RootRequestOutcome<Data>;
    try {
      outcome = await load();
    } catch (error) {
      outcome = { message: describeThrown(error), ok: false, status: null };
    }
    if (started !== sequence.current) return;
    dispatch(
      outcome.ok
        ? { data: outcome.data, type: "succeeded" }
        : { message: describeRootFailure(outcome), type: "failed" },
    );
  }, [load]);
  useEffect(() => {
    void run();
    return () => {
      sequence.current += 1;
    };
  }, [run]);
  const refresh = useCallback(() => void run(), [run]);
  return { refresh, state };
}
