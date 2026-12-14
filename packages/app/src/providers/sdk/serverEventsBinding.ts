import type { Tearleads } from "@tearleads/client-sdk";

import { useEffect, useState } from "react";
import type { SubscribeConnectionRefreshFn } from "../../host/AppHostConfig";
import { trackConnectAttempts } from "./connectAttemptTracker";
import { resyncContainerAccess } from "./containerAccessResync";
import type {
  ContainerInterestAcknowledgementInfo,
  ContainerInterestDeclaration,
} from "./containerInterest";
import { startScopedContainerInterest } from "./containerInterestBinding";
import {
  attachOrganizationReadModelSocket,
  handleOrganizationReadModelAccessRevoked,
  handleOrganizationReadModelHint,
  handleOrganizationReadModelInterestAcknowledgement,
} from "./organizationReadModelRealtime";
import { recordScopeOrganizationMemberships } from "./scopeOrganizationMemberships";
import { startServerEventsConnectionLoop } from "./serverEventsConnectionLoop";
import {
  createWsEventLogBatcher,
  formatWsConnectedLog,
  formatWsConnectFailedLog,
  formatWsDisconnectedLog,
  formatWsInterestUpdatedLog,
  formatWsReconnectScheduledLog,
  WS_INTEREST_TIMEOUT_LOG,
  WS_MEMBERSHIPS_UNAVAILABLE_LOG,
  type WsEventLogBatcher,
} from "./serverEventsLog";
import { routeIncomingWsMessage } from "./serverEventsRouting";

// Tracks an in-flight root re-list per sign-in so shared-container hints coalesce into a
// single sweep plus at most one trailing sweep, instead of firing concurrently.
const activeRootResyncBySignIn = new WeakMap<
  () => boolean,
  { readonly promise: Promise<void>; pending: boolean }
>();

// Re-list the user's root containers so a newly shared container appears without
// a manual refresh. The share has no node in the local tree to target yet, so
// this drives the root lane (the same sweep Explorer runs on open) rather than
// resyncContainerAccess's single-container path.
//
// The reconciler single-flights concurrent sweeps, so this never issues
// redundant parallel re-lists. A fresh-listing request never joins a sweep that
// was already running when the event arrived (an explorer catch-up, say), whose
// root list may predate the share; it queues behind it instead. The coalescing
// here additionally schedules one trailing sweep when events land while this
// sweep is in flight, so a share whose grant commits after the active sweep
// already fetched the root list is still picked up rather than waiting for the
// next event or manual refresh.
async function resyncRootContainers(
  tearleads: Tearleads,
  current = tearleads.session.captureSignIn(),
): Promise<void> {
  if (!current()) return;
  const active = activeRootResyncBySignIn.get(current);
  if (active) {
    active.pending = true;
    return active.promise;
  }

  const runSweep = async (): Promise<void> => {
    try {
      await tearleads.deviceFirst
        .open()
        .reconciler.reconcileRootContainersNow({ freshListing: true });
    } catch {
      // Runtime not ready; the next reconnect or manual refresh re-lists roots.
    }
  };

  const state = { pending: false, promise: runSweep() };
  activeRootResyncBySignIn.set(current, state);
  await state.promise;
  activeRootResyncBySignIn.delete(current);

  if (state.pending) {
    await resyncRootContainers(tearleads, current);
  }
}

function resyncDeclaredContainer(
  tearleads: Tearleads,
  handle: ContainerInterestDeclaration | null,
  containerIds: readonly string[],
): void {
  tearleads.events.invalidateAccessState();
  for (const containerId of containerIds) handle?.invalidate(containerId);
  void resyncContainerAccess(tearleads, containerIds).finally(() =>
    handle?.sync(),
  );
}

function resyncSharedContainerInterest(
  tearleads: Tearleads,
  handle: ContainerInterestDeclaration | null,
): void {
  tearleads.events.invalidateAccessState();
  void resyncRootContainers(tearleads).finally(() => handle?.retryRefused());
}

let nextEventId = 0;

function useRefreshGeneration(
  subscribeRefresh: SubscribeConnectionRefreshFn | undefined,
): number {
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!subscribeRefresh) {
      return;
    }
    return subscribeRefresh(() => {
      // Re-run even if connectivity stayed online. A suspended iOS socket or a
      // Wi-Fi/cellular path switch can leave readyState OPEN on a dead path.
      setGeneration((current) => current + 1);
    });
  }, [subscribeRefresh]);
  return generation;
}

// Applies the user's per-organization sync choices, including any made on
// another device while this one was disconnected. `currentRevision` is the
// revision an acknowledgement reported for the list as it is now: the SDK
// applies the list it holds under that revision instead of reading it again.
// A hint, or an acknowledgement without one, reads.
function refreshOrganizationMemberships(
  tearleads: Tearleads,
  log: (message: string) => void,
  currentRevision?: string | undefined,
): void {
  const domainScope = tearleads.runtime?.input().state.domainScope;
  void tearleads.organizations.memberships
    .refresh(currentRevision === undefined ? undefined : { currentRevision })
    .then((memberships) => {
      if (memberships && domainScope) {
        recordScopeOrganizationMemberships(domainScope, memberships);
      }
    })
    .catch(() => log(WS_MEMBERSHIPS_UNAVAILABLE_LOG));
}

function markServerEventsConnected(
  tearleads: Tearleads,
  log: (message: string) => void,
  organizationMembershipsRevision: string | undefined,
  ack: { readonly acceptedCount: number; readonly refusedCount: number },
): void {
  const reconnecting = tearleads.events.connectionGeneration > 0;
  if (reconnecting) {
    // A missed access_changed may represent a revoke, move, or container key
    // epoch change. Drop cached writer projections before the HTTP sweep.
    tearleads.events.invalidateAccessState();
  }
  // The declaration acknowledgement is the ordering barrier: routing is live
  // before the SDK closes the lossy interval. Advancing the connection
  // generation here is what starts that catch-up, on a first connection as on
  // a reconnect: the container store re-lists the tree, and the reconciler
  // lists each document lane that moved and owes a read to each document
  // that moved in it.
  tearleads.events.setConnected(true);
  // Any connect may have missed a membership hint. The acknowledgement's
  // revision was read after this socket began receiving the user's hints, so
  // a change is in it or arrives as a hint after it.
  refreshOrganizationMemberships(
    tearleads,
    log,
    organizationMembershipsRevision,
  );
  log(
    formatWsConnectedLog({
      acceptedCount: ack.acceptedCount,
      generation: Math.max(1, tearleads.events.connectionGeneration),
      reconnecting,
      refusedCount: ack.refusedCount,
    }),
  );
}

function routeSocketMessage(
  tearleads: Tearleads,
  ws: WebSocket,
  event: MessageEvent,
  interestHandle: ContainerInterestDeclaration | null,
  log: (message: string) => void,
  logBatcher: WsEventLogBatcher,
  consumeInitialAck: () => ContainerInterestAcknowledgementInfo | null,
  onInitialAcknowledged?: () => void,
) {
  routeIncomingWsMessage(String(event.data), {
    onContainerInterestAcknowledged: (
      declarationId,
      containerIds,
      organizationMembershipsRevision,
    ) => {
      if (!interestHandle?.acknowledge(declarationId, containerIds)) {
        return;
      }
      const initialAck = consumeInitialAck();
      markServerEventsConnected(
        tearleads,
        log,
        organizationMembershipsRevision,
        {
          acceptedCount: initialAck?.acceptedCount ?? containerIds.length,
          refusedCount: initialAck?.refusedCount ?? 0,
        },
      );
      onInitialAcknowledged?.();
    },
    onMessage: logBatcher.recordMessage,
    onOrganizationInterestAcknowledged: (
      declarationId,
      organizationId,
      authorized,
    ) => {
      handleOrganizationReadModelInterestAcknowledgement(
        tearleads,
        ws,
        declarationId,
        organizationId,
        authorized,
      );
    },
    onOrganizationReadModelChanged: (organizationId, cursor) => {
      handleOrganizationReadModelHint(tearleads, organizationId, cursor);
    },
    onOrganizationReadModelAccessRevoked: (organizationId) => {
      handleOrganizationReadModelAccessRevoked(tearleads, organizationId);
    },
    onOrganizationMembershipsChanged: () =>
      refreshOrganizationMemberships(tearleads, log),
    onResyncRequired: (containerIds) =>
      resyncDeclaredContainer(tearleads, interestHandle, containerIds),
    onSharedWithYou: () => {
      resyncSharedContainerInterest(tearleads, interestHandle);
      // Joining (or rejoining) an organization arrives as a share; a
      // rejoin starts with the member's earlier choices cleared.
      refreshOrganizationMemberships(tearleads, log);
    },
    onServerEvent: (data) => {
      tearleads.events.push({ ...data, id: String(nextEventId++) });
    },
    onUnrecognized: logBatcher.recordUnrecognized,
  });
}

function stopWithSession(
  session: Tearleads["session"],
  current: () => boolean,
  stop: () => void,
) {
  // A same-bearer replacement can deliver a frame before React cleanup.
  const retire = () => {
    if (!current()) stop();
  };
  const unsubscribe = session.subscribe(retire);
  retire();
  return () => {
    unsubscribe();
    stop();
  };
}

function bindServerEventsSession(input: {
  readonly log: (message: string) => void;
  readonly signInCurrent: () => boolean;
  readonly tearleads: Tearleads;
  readonly wsUrl: string;
}): () => void {
  const { log, signInCurrent, tearleads, wsUrl } = input;
  const logBatcher = createWsEventLogBatcher(log);
  let detachOrganizationSocket: (() => void) | null = null;
  let interestHandle: ContainerInterestDeclaration | null = null;
  let latestInitialAck: ContainerInterestAcknowledgementInfo | null = null;
  const consumeInitialAck = () => {
    const ack = latestInitialAck;
    latestInitialAck = null;
    return ack;
  };
  const stopDeclarations = (): void => {
    interestHandle?.stop();
    interestHandle = null;
    latestInitialAck = null;
    detachOrganizationSocket?.();
    detachOrganizationSocket = null;
  };
  const attempts = trackConnectAttempts(tearleads.events, undefined, {
    onTimeout: () => log(WS_INTEREST_TIMEOUT_LOG),
  });
  const stopLoop = startServerEventsConnectionLoop({
    onAttemptStart: attempts.begin,
    onAttemptFailed: (reason) => {
      attempts.end();
      log(formatWsConnectFailedLog(reason));
    },
    onDisconnect: (details) => {
      stopDeclarations();
      tearleads.events.setConnected(false);
      attempts.end();
      if (details?.reason === "stopped") logBatcher.dispose();
      else logBatcher.flush();
      if (details) log(formatWsDisconnectedLog(details));
    },
    onMessage: (ws, event) => {
      if (!signInCurrent()) return;
      routeSocketMessage(
        tearleads,
        ws,
        event,
        interestHandle,
        log,
        logBatcher,
        consumeInitialAck,
        attempts.end,
      );
    },
    onOpen: (ws) => {
      // A socket opens with no container interest and routes no container
      // hint until this declaration is installed. Transport open is not the
      // ordering barrier: the matching acknowledgement is, after the server
      // has synchronously installed the authoritative current set.
      interestHandle?.stop();
      interestHandle = startScopedContainerInterest(tearleads, ws, {
        canRebind: signInCurrent,
        heldMembershipsRevision: () =>
          tearleads.organizations.memberships.appliedRevision(),
        onAcknowledged: (info) => {
          if (info.initial) latestInitialAck = info;
          else log(formatWsInterestUpdatedLog(info));
        },
        onRebindUnavailable: () => {
          attempts.end();
          ws.close();
        },
      });
      // A declaration waiting for the local tree to load sends once it is
      // ready, usually milliseconds later: work that defers to this attempt
      // keeps waiting, bounded by the acknowledgement deadline. A socket
      // with no declaration will never be acknowledged.
      if (interestHandle.awaitingInitialAcknowledgement()) {
        attempts.awaitAcknowledgement();
      } else attempts.end();
      detachOrganizationSocket?.();
      detachOrganizationSocket = attachOrganizationReadModelSocket(
        tearleads,
        ws,
      );
    },
    onReconnectScheduled: (info) => log(formatWsReconnectScheduledLog(info)),
    openSocket: (ticket) => tearleads.openServerEventsSocket(wsUrl, ticket),
    requestTicket: () => tearleads.requestWebSocketTicket(),
  });
  return stopWithSession(
    tearleads.session,
    signInCurrent,
    attempts.endingWith(() => {
      stopLoop();
      logBatcher.dispose();
    }),
  );
}

export function useServerEventsBinding(
  tearleads: Tearleads,
  wsUrl: string,
  authToken: string | null,
  log: (message: string) => void,
  syncEnabled: boolean,
  online: boolean,
  subscribeConnectionRefresh?: SubscribeConnectionRefreshFn | undefined,
): void {
  const refreshGeneration = useRefreshGeneration(subscribeConnectionRefresh);
  const signInCurrent = tearleads.session.captureSignIn();

  useEffect(() => {
    // In local-only mode the events WebSocket stays closed: no server
    // invalidations, interest declarations, or resync signals. The reconciler
    // and upload paths pause independently via the resolved runtime
    // `state.online` (Session.syncEnabled), so both sync channels are off.
    if (!signInCurrent() || !authToken || !wsUrl || !syncEnabled || !online) {
      return;
    }
    return bindServerEventsSession({ log, signInCurrent, tearleads, wsUrl });
  }, [
    authToken,
    log,
    online,
    refreshGeneration,
    signInCurrent,
    syncEnabled,
    tearleads,
    wsUrl,
  ]);
}
