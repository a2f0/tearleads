import {
  type DomainScope,
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";

import { useEffect, useState } from "react";
import type { SubscribeConnectionRefreshFn } from "../../host/AppHostConfig";
import { trackConnectAttempts } from "./connectAttemptTracker";
import { resyncContainerAccess } from "./containerAccessResync";
import {
  type ContainerInterestDeclaration,
  startContainerInterestDeclaration as declareInterest,
} from "./containerInterest";
import {
  type ContainerInterestBindingState,
  transitionContainerInterestBinding,
} from "./containerInterestBindingMachine";
import {
  attachOrganizationReadModelSocket,
  handleOrganizationReadModelAccessRevoked,
  handleOrganizationReadModelHint,
  handleOrganizationReadModelInterestAcknowledgement,
} from "./organizationReadModelRealtime";
import { recordScopeOrganizationMemberships } from "./scopeOrganizationMemberships";
import { startServerEventsConnectionLoop } from "./serverEventsConnectionLoop";
import { routeIncomingWsMessage } from "./serverEventsRouting";

export interface StartContainerInterestBindingOptions {
  /** Guard preventing rebind after a sign-in replacement retires the session. */
  readonly canRebind?: () => boolean;
  /** Called if an asynchronous rebind cannot open the replacement scope's store. */
  readonly onRebindUnavailable?: () => void;
  /** The membership list revision to name on the full declaration, if held. */
  readonly heldMembershipsRevision?: () => string | undefined;
}

const NOOP_DECLARATION: ContainerInterestDeclaration = {
  acknowledge: () => false,
  awaitingInitialAcknowledgement: () => false,
  invalidate: () => undefined,
  retryRefused: () => undefined,
  stop: () => undefined,
  sync: () => undefined,
};

function closeRetiredSocket(
  tearleads: Tearleads,
  scope: DomainScope,
  ws: WebSocket,
): void {
  if (tearleads.domainScope === scope || tearleads.events.connected) {
    tearleads.events.setConnected(false);
  }
  ws.close();
}

export function startContainerInterestDeclaration(
  tearleads: Tearleads,
  ws: WebSocket,
  options?: StartContainerInterestBindingOptions,
): ContainerInterestDeclaration {
  const capturedSignIn = tearleads.session?.captureSignIn?.();
  const isRebindAllowed = (): boolean =>
    (capturedSignIn ? capturedSignIn() : true) &&
    (options?.canRebind?.() ?? true);
  let state: ContainerInterestBindingState = {
    status: "awaiting-tree",
    scope: tearleads.domainScope,
  };
  let activeHandle: ContainerInterestDeclaration = NOOP_DECLARATION;
  let detachCoordinator: (() => void) | null = null;

  const detachActive = (): void => {
    detachCoordinator?.();
    detachCoordinator = null;
    activeHandle.stop();
    activeHandle = NOOP_DECLARATION;
  };

  const handleScopeRetired = (scope: DomainScope): void => {
    const transition = transitionContainerInterestBinding(state, {
      type: "scope-retired",
      scope,
      nextScope: tearleads.domainScope,
      canRebind: isRebindAllowed(),
      socketOpen: ws.readyState === WebSocket.OPEN,
    });
    state = transition.state;
    if (transition.effect === "rebind" && state.status === "awaiting-tree") {
      bindScope(state.scope, true);
      return;
    }
    if (transition.effect === "close-socket") {
      detachActive();
      closeRetiredSocket(tearleads, scope, ws);
    }
  };

  const bindScope = (scope: DomainScope, isRebind: boolean): void => {
    detachActive();
    const coordinator = getOrCreateDomainSyncCoordinator(scope);
    activeHandle = declareInterest(tearleads, ws, {
      ...(options?.heldMembershipsRevision
        ? { heldMembershipsRevision: options.heldMembershipsRevision }
        : {}),
      onDeclared: () => {
        state = transitionContainerInterestBinding(state, {
          type: "declaration-sent",
          scope,
        }).state;
      },
      onUnavailable: () => {
        // A scope that retired mid-open is handled by the coordinator check
        // right below instead of stranding the socket as unavailable.
        if (coordinator.isDisposed()) return;
        const next = transitionContainerInterestBinding(state, {
          type: "bind-failed",
          scope,
        });
        state = next.state;
        if (isRebind && next.effect === "mark-unavailable") {
          options?.onRebindUnavailable?.();
        }
      },
    });
    if (state.status === "stopped") {
      detachActive();
      return;
    }
    // A socket owns its declaration queue and its acknowledged tree. When the
    // bound scope retires before anything was declared on the socket (e.g.
    // SQLite finished booting after recovery-key restore, or retired mid-open),
    // rebind in place to the replacement scope; once a declaration was sent,
    // close the socket so the reconnect loop establishes a fresh barrier.
    const onCoordinatorChange = (): void => {
      if (coordinator.isDisposed()) handleScopeRetired(scope);
    };
    detachCoordinator = coordinator.subscribe(onCoordinatorChange);
    onCoordinatorChange();
  };

  bindScope(state.scope, false);

  return {
    acknowledge: (declarationId, acceptedIds) =>
      activeHandle.acknowledge(declarationId, acceptedIds),
    awaitingInitialAcknowledgement: () =>
      (state.status === "awaiting-tree" || state.status === "declared") &&
      activeHandle.awaitingInitialAcknowledgement(),
    invalidate: (containerId) => activeHandle.invalidate(containerId),
    retryRefused: () => activeHandle.retryRefused(),
    stop: () => {
      state = transitionContainerInterestBinding(state, {
        type: "stop",
      }).state;
      detachActive();
    },
    sync: () => activeHandle.sync(),
  };
}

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
    .catch(() => log("WebSocket: organization memberships unavailable"));
}

function markServerEventsConnected(
  tearleads: Tearleads,
  log: (message: string) => void,
  organizationMembershipsRevision: string | undefined,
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
  log("WebSocket: interest declaration acknowledged");
  log("WebSocket connected");
}

function routeSocketMessage(
  tearleads: Tearleads,
  ws: WebSocket,
  event: MessageEvent,
  interestHandle: ContainerInterestDeclaration | null,
  log: (message: string) => void,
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
      markServerEventsConnected(
        tearleads,
        log,
        organizationMembershipsRevision,
      );
      onInitialAcknowledged?.();
    },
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
    let detachOrganizationSocket: (() => void) | null = null;
    let interestHandle: ContainerInterestDeclaration | null = null;
    const stopDeclarations = (): void => {
      interestHandle?.stop();
      interestHandle = null;
      detachOrganizationSocket?.();
      detachOrganizationSocket = null;
    };
    const attempts = trackConnectAttempts(tearleads.events, undefined, {
      onTimeout: () => log("WebSocket: interest acknowledgement timed out"),
    });
    const stopLoop = startServerEventsConnectionLoop({
      onAttemptStart: attempts.begin,
      onAttemptFailed: attempts.end,
      onDisconnect: () => {
        stopDeclarations();
        tearleads.events.setConnected(false);
        attempts.end();
      },
      onMessage: (ws, event) => {
        if (!signInCurrent()) return;
        routeSocketMessage(
          tearleads,
          ws,
          event,
          interestHandle,
          log,
          attempts.end,
        );
      },
      onOpen: (ws) => {
        // A socket opens with no container interest and routes no container
        // hint until this declaration is installed. Transport open is not the
        // ordering barrier: the matching acknowledgement is, after the server
        // has synchronously installed the authoritative current set.
        interestHandle?.stop();
        interestHandle = startContainerInterestDeclaration(tearleads, ws, {
          canRebind: signInCurrent,
          heldMembershipsRevision: () =>
            tearleads.organizations.memberships.appliedRevision(),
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
      openSocket: (ticket) => tearleads.openServerEventsSocket(wsUrl, ticket),
      requestTicket: () => tearleads.requestWebSocketTicket(),
    });
    return stopWithSession(
      tearleads.session,
      signInCurrent,
      attempts.endingWith(stopLoop),
    );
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
