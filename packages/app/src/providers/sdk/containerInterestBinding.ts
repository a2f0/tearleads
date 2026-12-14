import {
  type DomainScope,
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type ContainerInterestAcknowledgementInfo,
  type ContainerInterestDeclaration,
  startContainerInterestDeclaration as declareInterest,
} from "./containerInterest";
import {
  type ContainerInterestBindingState,
  transitionContainerInterestBinding,
} from "./containerInterestBindingMachine";

interface StartContainerInterestBindingOptions {
  /** Guard preventing rebind after a sign-in replacement retires the session. */
  readonly canRebind?: () => boolean;
  /** Called once a matching `known_containers_ack` is reconciled. */
  readonly onAcknowledged?: (
    info: ContainerInterestAcknowledgementInfo,
  ) => void;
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
      ...(options?.onAcknowledged
        ? { onAcknowledged: options.onAcknowledged }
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
