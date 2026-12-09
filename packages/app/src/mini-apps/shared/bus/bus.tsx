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
  // Claims a pending message for delivery. Returns true exactly once per
  // message, so two subscribers of the same app (or an effect React runs
  // twice) never both handle it.
  claimMiniAppMessage: (sequence: number) => boolean;
  openMiniApp: (request: OpenMiniAppRequest) => void;
  sendMiniAppMessage: (message: MiniAppMessage) => void;
}

interface MiniAppBusMessages {
  // Undelivered messages in send order. A message waits here until a
  // subscriber of its app claims it, so a burst of sends, or a send to an app
  // whose window has not mounted yet, loses nothing.
  pendingMessages: ReadonlyArray<MiniAppMessageEnvelope>;
}

function isMiniAppMessageFor<AppId extends MiniAppId>(
  message: MiniAppMessage,
  appId: AppId,
): message is Extract<MiniAppMessage, { appId: AppId }> {
  return message.appId === appId;
}

const MiniAppBusActionsContext = createContext<MiniAppBusActions | null>(null);
const MiniAppBusMessagesContext = createContext<MiniAppBusMessages | null>(
  null,
);

function useMiniAppBusMessages() {
  const context = useContext(MiniAppBusMessagesContext);
  if (!context) {
    throw new Error("useMiniAppBusMessages requires MiniAppBusProvider");
  }

  return context;
}

export function useMiniAppBusActions() {
  const context = useContext(MiniAppBusActionsContext);
  if (!context) {
    throw new Error("useMiniAppBusActions requires MiniAppBusProvider");
  }

  return context;
}

function useClaimMiniAppMessages<AppId extends MiniAppId>(
  appId: AppId,
  claimMiniAppMessage: ((sequence: number) => boolean) | null,
  pendingMessages: ReadonlyArray<MiniAppMessageEnvelope> | null,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
) {
  const hostWindowId = useMiniAppWindowRouteSegments(appId)?.windowId ?? null;

  useEffect(() => {
    if (!claimMiniAppMessage || !pendingMessages) {
      return;
    }
    for (const { message, sequence, windowId } of pendingMessages) {
      if (
        isMiniAppMessageFor(message, appId) &&
        (windowId === null || windowId === hostWindowId) &&
        claimMiniAppMessage(sequence)
      ) {
        onMessage(message);
      }
    }
  }, [appId, claimMiniAppMessage, hostWindowId, onMessage, pendingMessages]);
}

export function useMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
) {
  const { claimMiniAppMessage } = useMiniAppBusActions();
  const { pendingMessages } = useMiniAppBusMessages();
  useClaimMiniAppMessages(
    appId,
    claimMiniAppMessage,
    pendingMessages,
    onMessage,
  );
}

/**
 * Like `useMiniAppMessage`, but silently no-ops when rendered outside a
 * `MiniAppBusProvider` (for example in isolated unit tests).
 */
export function useOptionalMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  onMessage: (message: Extract<MiniAppMessage, { appId: AppId }>) => void,
) {
  const actions = useContext(MiniAppBusActionsContext);
  const messages = useContext(MiniAppBusMessagesContext);
  useClaimMiniAppMessages(
    appId,
    actions?.claimMiniAppMessage ?? null,
    messages?.pendingMessages ?? null,
    onMessage,
  );
}

/**
 * True when an undelivered bus message matching `appId` (and optional
 * `predicate`) is queued for this host window or any subscriber of `appId`.
 */
export function useHasPendingMiniAppMessage<AppId extends MiniAppId>(
  appId: AppId,
  predicate?: (message: Extract<MiniAppMessage, { appId: AppId }>) => boolean,
): boolean {
  const messages = useContext(MiniAppBusMessagesContext);
  const hostWindowId = useMiniAppWindowRouteSegments(appId)?.windowId ?? null;
  if (!messages) {
    return false;
  }
  return messages.pendingMessages.some(
    ({ message, windowId }) =>
      isMiniAppMessageFor(message, appId) &&
      (windowId === null || windowId === hostWindowId) &&
      (predicate ? predicate(message) : true),
  );
}

export function MiniAppBusProvider({ children }: PropsWithChildren) {
  const appNavigation = useAppNavigationActions();
  const sequenceRef = useRef(0);
  // Claims are recorded synchronously, ahead of the state update that drops
  // the message, because every subscriber's effect in one commit sees the same
  // pending snapshot. A delivered sequence leaves the snapshot on the next
  // render and is never claimed again, so its entry can be dropped then.
  const claimedRef = useRef(new Set<number>());
  const [pendingMessages, setPendingMessages] = useState<
    ReadonlyArray<MiniAppMessageEnvelope>
  >([]);

  const enqueueMessage = useCallback(
    (message: MiniAppMessage, windowId: string | null) => {
      const sequence = sequenceRef.current + 1;
      sequenceRef.current = sequence;
      setPendingMessages((current) => [
        ...current,
        { message, sequence, windowId },
      ]);
    },
    [],
  );
  const sendMiniAppMessage = useCallback(
    (message: MiniAppMessage) => enqueueMessage(message, null),
    [enqueueMessage],
  );

  // Runs after every subscriber effect of the commit that rendered this
  // snapshot, so a sequence missing from it can no longer be offered.
  useEffect(() => {
    const pending = new Set(
      pendingMessages.map((envelope) => envelope.sequence),
    );
    for (const sequence of claimedRef.current) {
      if (!pending.has(sequence)) {
        claimedRef.current.delete(sequence);
      }
    }
  }, [pendingMessages]);

  const claimMiniAppMessage = useCallback((sequence: number) => {
    if (claimedRef.current.has(sequence)) {
      return false;
    }
    claimedRef.current.add(sequence);
    setPendingMessages((current) =>
      current.filter((envelope) => envelope.sequence !== sequence),
    );
    return true;
  }, []);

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
        enqueueMessage(message, windowId);
      }
    },
    [appNavigation, enqueueMessage],
  );

  const actions = useMemo(
    () => ({
      claimMiniAppMessage,
      openMiniApp,
      sendMiniAppMessage,
    }),
    [claimMiniAppMessage, openMiniApp, sendMiniAppMessage],
  );
  const messages = useMemo(() => ({ pendingMessages }), [pendingMessages]);

  return (
    <MiniAppBusActionsContext.Provider value={actions}>
      <MiniAppBusMessagesContext.Provider value={messages}>
        {children}
      </MiniAppBusMessagesContext.Provider>
    </MiniAppBusActionsContext.Provider>
  );
}
