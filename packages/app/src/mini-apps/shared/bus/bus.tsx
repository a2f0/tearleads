import { useMiniAppWindowRouteSegments } from "@tearleads/windowing";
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
import { useAppNavigationActions } from "../../../navigation/AppNavigationProvider";
import type {
  MiniAppId,
  MiniAppMessage,
  OpenMiniAppRequest,
} from "../../types";

interface MiniAppMessageEnvelope {
  message: MiniAppMessage;
  sequence: number;
  // The window openMiniApp opened or raised for this message. Only that
  // window's subscriber takes it; null lets any subscriber of the app.
  windowId: string | null;
}

interface MiniAppBusActions {
  openMiniApp: (request: OpenMiniAppRequest) => void;
  sendMiniAppMessage: (message: MiniAppMessage) => void;
}

interface MiniAppBusStore {
  // Claims a pending message for delivery. Returns true exactly once per
  // message, so two subscribers of the same app (or an effect React runs
  // twice) never both handle it.
  claim: (appId: MiniAppId, sequence: number) => boolean;
  enqueue: (message: MiniAppMessage, windowId: string | null) => void;
  getPending: (appId: MiniAppId) => ReadonlyArray<MiniAppMessageEnvelope>;
  subscribe: (appId: MiniAppId, listener: () => void) => () => void;
}

const EMPTY_MESSAGES: ReadonlyArray<MiniAppMessageEnvelope> = [];

function createMiniAppBusStore(): MiniAppBusStore {
  let sequence = 0;
  const pendingByApp = new Map<
    MiniAppId,
    ReadonlyArray<MiniAppMessageEnvelope>
  >();
  const listenersByApp = new Map<MiniAppId, Set<() => void>>();

  const notify = (appId: MiniAppId) => {
    const listeners = listenersByApp.get(appId);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    claim(appId, targetSequence) {
      const current = pendingByApp.get(appId);
      if (!current?.some((envelope) => envelope.sequence === targetSequence)) {
        return false;
      }
      const next = current.filter(
        (envelope) => envelope.sequence !== targetSequence,
      );
      if (next.length === 0) {
        pendingByApp.delete(appId);
      } else {
        pendingByApp.set(appId, next);
      }
      notify(appId);
      return true;
    },
    enqueue(message, windowId) {
      sequence += 1;
      const current = pendingByApp.get(message.appId) ?? EMPTY_MESSAGES;
      pendingByApp.set(message.appId, [
        ...current,
        { message, sequence, windowId },
      ]);
      notify(message.appId);
    },
    getPending(appId) {
      return pendingByApp.get(appId) ?? EMPTY_MESSAGES;
    },
    subscribe(appId, listener) {
      let listeners = listenersByApp.get(appId);
      if (!listeners) {
        listeners = new Set();
        listenersByApp.set(appId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          listenersByApp.delete(appId);
        }
      };
    },
  };
}

function isMiniAppMessageFor<AppId extends MiniAppId>(
  message: MiniAppMessage,
  appId: AppId,
): message is Extract<MiniAppMessage, { appId: AppId }> {
  return message.appId === appId;
}

const MiniAppBusActionsContext = createContext<MiniAppBusActions | null>(null);
const MiniAppBusStoreContext = createContext<MiniAppBusStore | null>(null);

export function useMiniAppBusActions() {
  const context = useContext(MiniAppBusActionsContext);
  if (!context) {
    throw new Error("useMiniAppBusActions requires MiniAppBusProvider");
  }

  return context;
}

/**
 * Like `useMiniAppBusActions`, but returns `null` when rendered outside a
 * `MiniAppBusProvider` (for example in isolated unit tests).
 */
export function useOptionalMiniAppBusActions(): MiniAppBusActions | null {
  return useContext(MiniAppBusActionsContext);
}

function usePendingMiniAppMessages(
  store: MiniAppBusStore | null,
  appId: MiniAppId,
): ReadonlyArray<MiniAppMessageEnvelope> {
  const current = store ? store.getPending(appId) : EMPTY_MESSAGES;
  const [, setSnapshot] = useState(current);

  useEffect(() => {
    if (!store) {
      return undefined;
    }
    const sync = () => {
      setSnapshot(store.getPending(appId));
    };
    const unsubscribe = store.subscribe(appId, sync);
    sync();
    return unsubscribe;
  }, [appId, store]);

  return current;
}

function useClaimMiniAppMessages<AppId extends MiniAppId>(
  appId: AppId,
  store: MiniAppBusStore | null,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
  predicate?: (message: Extract<MiniAppMessage, { appId: AppId }>) => boolean,
) {
  const pendingMessages = usePendingMiniAppMessages(store, appId);
  const hostWindowId = useMiniAppWindowRouteSegments(appId)?.windowId ?? null;

  useEffect(() => {
    if (!store || pendingMessages.length === 0) {
      return;
    }
    for (const { message, sequence, windowId } of pendingMessages) {
      if (
        isMiniAppMessageFor(message, appId) &&
        (windowId === null || windowId === hostWindowId) &&
        (!predicate || predicate(message)) &&
        store.claim(appId, sequence)
      ) {
        onMessage(message);
      }
    }
  }, [appId, hostWindowId, onMessage, pendingMessages, predicate, store]);
}

export function useMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
) {
  const store = useContext(MiniAppBusStoreContext);
  if (!store) {
    throw new Error("useMiniAppMessage requires MiniAppBusProvider");
  }
  useClaimMiniAppMessages(appId, store, onMessage);
}

/**
 * Like `useMiniAppMessage`, but silently no-ops when rendered outside a
 * `MiniAppBusProvider` (for example in isolated unit tests). Passing a
 * `predicate` claims only matching messages so sibling subscribers for the same
 * app do not consume each other's messages.
 */
export function useOptionalMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
  predicate?: (message: Extract<MiniAppMessage, { appId: AppId }>) => boolean,
) {
  const store = useContext(MiniAppBusStoreContext);
  useClaimMiniAppMessages(appId, store, onMessage, predicate);
}

/**
 * True when an undelivered bus message matching `appId` (and optional
 * `predicate`) is queued for this host window or any subscriber of `appId`.
 * Subscribes only to `appId`'s queue so traffic for other apps does not
 * re-render this component.
 */
export function useHasPendingMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  predicate?: (message: Extract<MiniAppMessage, { appId: AppId }>) => boolean,
): boolean {
  const store = useContext(MiniAppBusStoreContext);
  const pendingMessages = usePendingMiniAppMessages(store, appId);
  const hostWindowId = useMiniAppWindowRouteSegments(appId)?.windowId ?? null;
  if (!store || pendingMessages.length === 0) {
    return false;
  }
  return pendingMessages.some(
    ({ message, windowId }) =>
      isMiniAppMessageFor(message, appId) &&
      (windowId === null || windowId === hostWindowId) &&
      (predicate ? predicate(message) : true),
  );
}

export function MiniAppBusProvider({ children }: PropsWithChildren) {
  const appNavigation = useAppNavigationActions();
  const storeRef = useRef<MiniAppBusStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createMiniAppBusStore();
  }
  const store = storeRef.current;

  const sendMiniAppMessage = useCallback(
    (message: MiniAppMessage) => store.enqueue(message, null),
    [store],
  );

  const openMiniApp = useCallback(
    ({
      appId,
      message,
      pathSegments,
      position,
      reuseExisting,
    }: OpenMiniAppRequest) => {
      const windowId = appNavigation.openMiniApp({
        appId,
        ...(pathSegments ? { pathSegments } : {}),
        ...(position ? { position } : {}),
        ...(reuseExisting === undefined ? {} : { reuseExisting }),
      });

      if (message) {
        store.enqueue(message, windowId);
      }
    },
    [appNavigation, store],
  );

  const actions = useMemo(
    () => ({
      openMiniApp,
      sendMiniAppMessage,
    }),
    [openMiniApp, sendMiniAppMessage],
  );

  return (
    <MiniAppBusActionsContext.Provider value={actions}>
      <MiniAppBusStoreContext.Provider value={store}>
        {children}
      </MiniAppBusStoreContext.Provider>
    </MiniAppBusActionsContext.Provider>
  );
}
