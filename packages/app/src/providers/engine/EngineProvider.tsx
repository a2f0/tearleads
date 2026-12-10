import type { EngineClient } from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import {
  type EngineProviderEvent,
  type EngineProviderState,
  INITIAL_ENGINE_PROVIDER_STATE,
  transitionEngineProviderState,
} from "./engineProviderMachine";

export interface EngineHostContextValue {
  readonly available: boolean;
  readonly client: EngineClient | null;
  readonly close: () => Promise<void>;
  readonly open: (options: CreateEngineClientOptions) => Promise<EngineClient>;
  readonly state: EngineProviderState;
}

const EngineHostContext = createContext<EngineHostContextValue | null>(null);

async function closeClientsBestEffort(
  clients: ReadonlyArray<EngineClient>,
): Promise<void> {
  await Promise.all(
    clients.map((client) =>
      client.close().catch(() => {
        // Best-effort engine teardown during close/unmount/supersede.
      }),
    ),
  );
}

/**
 * Owns the host's reactive Rust {@link EngineClient} lifecycle inside the app
 * runtime tree, consuming {@link AppHostConfigOptions.createEngineClient} and
 * tagging every async open with a monotonic request id so stale opens close
 * cleanly on supersede or unmount.
 */
export function EngineProvider({ children }: PropsWithChildren) {
  const { createEngineClient } = useAppHostConfig();
  const [state, setState] = useState<EngineProviderState>(
    INITIAL_ENGINE_PROVIDER_STATE,
  );
  const stateRef = useRef<EngineProviderState>(INITIAL_ENGINE_PROVIDER_STATE);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const applyEvent = useCallback(
    (event: EngineProviderEvent): ReadonlyArray<EngineClient> => {
      const next = transitionEngineProviderState(stateRef.current, event);
      stateRef.current = next.state;
      if (mountedRef.current) {
        setState(next.state);
      }
      return next.closeClients;
    },
    [],
  );

  const close = useCallback(async () => {
    requestIdRef.current += 1;
    const toClose = applyEvent({ type: "CLOSED" });
    await closeClientsBestEffort(toClose);
  }, [applyEvent]);

  const open = useCallback(
    async (options: CreateEngineClientOptions): Promise<EngineClient> => {
      if (!createEngineClient) {
        throw new Error(
          "Rust engine client is unavailable in this host configuration.",
        );
      }
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      const superseded = applyEvent({ requestId, type: "OPEN_STARTED" });
      await closeClientsBestEffort(superseded);
      try {
        const client = await createEngineClient(options);
        if (!mountedRef.current || requestIdRef.current !== requestId) {
          await closeClientsBestEffort([client]);
          throw new Error("Rust engine open was superseded before completion.");
        }
        const stale = applyEvent({ client, requestId, type: "OPEN_SUCCEEDED" });
        if (stale.length > 0) {
          await closeClientsBestEffort(stale);
          throw new Error("Rust engine open was superseded before completion.");
        }
        return client;
      } catch (error) {
        const message = unknownErrorMessage(error);
        applyEvent({ error: message, requestId, type: "OPEN_FAILED" });
        throw error;
      }
    },
    [applyEvent, createEngineClient],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      const toClose = transitionEngineProviderState(stateRef.current, {
        type: "CLOSED",
      });
      stateRef.current = toClose.state;
      void closeClientsBestEffort(toClose.closeClients);
    };
  }, []);

  const value = useMemo<EngineHostContextValue>(
    () => ({
      available: createEngineClient !== undefined,
      client: state.status === "ready" ? state.client : null,
      close,
      open,
      state,
    }),
    [close, createEngineClient, open, state],
  );

  return (
    <EngineHostContext.Provider value={value}>
      {children}
    </EngineHostContext.Provider>
  );
}

/** Returns the active Rust engine host context, or `null` outside `EngineProvider`. */
export function useOptionalEngineHost(): EngineHostContextValue | null {
  return useContext(EngineHostContext);
}
