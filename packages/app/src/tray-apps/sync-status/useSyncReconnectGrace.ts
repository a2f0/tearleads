import { useEffect, useState } from "react";
import {
  IDLE_SYNC_RECONNECT_GRACE,
  isSyncReconnecting,
  transitionSyncReconnectGrace,
} from "./syncReconnectGraceMachine";

/** How long quiet transient retries stay as syncing before showing reconnecting. */
const DEFAULT_SYNC_RECONNECT_GRACE_MS = 20_000;

/**
 * Escalates quiet engine retries into `reconnecting` only after `graceMs` of
 * continuous retrying (see `syncReconnectGraceMachine`), keeping brief mobile
 * drops calm.
 */
export function useSyncReconnectGrace(
  retrying: boolean,
  graceMs: number = DEFAULT_SYNC_RECONNECT_GRACE_MS,
): boolean {
  const [state, setState] = useState(IDLE_SYNC_RECONNECT_GRACE);

  useEffect(() => {
    setState((current) =>
      transitionSyncReconnectGrace(current, {
        retrying,
        type: "retrying-changed",
      }),
    );
  }, [retrying]);

  useEffect(() => {
    if (state.status !== "grace") return;
    const timer = setTimeout(
      () =>
        setState((current) =>
          transitionSyncReconnectGrace(current, { type: "grace-elapsed" }),
        ),
      graceMs,
    );
    return () => clearTimeout(timer);
  }, [graceMs, state]);

  return isSyncReconnecting(state);
}
