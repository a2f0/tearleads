import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import type { DomainScope } from "@tearleads/client-sdk";
import {
  ContainerInterestBindingEventKind,
  ContainerInterestBindingStatus,
  CoreContainerInterestBindingEffect,
} from "@tearleads/core";

/**
 * Lifecycle of one WebSocket's container-interest binding to a Tearleads
 * `DomainScope`, backed by `tearleads-viewmodels`.
 *
 * - `awaiting-tree`: bound to `scope`, but the local tree has not yet emitted a
 *   ready snapshot, so no `known_containers` frame has been sent on the socket.
 *   If SQLite or identity finishes booting and rotates `domainScope`, the open
 *   socket can rebind in place to the replacement scope without losing the
 *   connection or leaking the pre-ready scope.
 * - `declared`: at least one `known_containers` frame has been sent for `scope`.
 *   Any later scope retirement must close the socket so the reconnect loop
 *   establishes a fresh server-side ordering barrier.
 * - `unavailable`: opening `deviceFirst.open().containerStore` failed.
 * - `stopped`: explicitly stopped or closed after scope retirement.
 */
export type ContainerInterestBindingState =
  | { readonly status: "awaiting-tree"; readonly scope: DomainScope }
  | { readonly status: "declared"; readonly scope: DomainScope }
  | { readonly status: "unavailable"; readonly scope: DomainScope }
  | { readonly status: "stopped" };

export type ContainerInterestBindingEvent =
  | { readonly type: "declaration-sent"; readonly scope: DomainScope }
  | { readonly type: "bind-failed"; readonly scope: DomainScope }
  | {
      readonly type: "scope-retired";
      readonly scope: DomainScope;
      readonly nextScope: DomainScope;
      readonly canRebind: boolean;
      readonly socketOpen: boolean;
    }
  | { readonly type: "stop" };

export type ContainerInterestBindingEffect =
  | "none"
  | "rebind"
  | "close-socket"
  | "mark-unavailable";

export interface ContainerInterestBindingTransition {
  readonly state: ContainerInterestBindingState;
  readonly effect: ContainerInterestBindingEffect;
}

function toProtoStatus(
  state: ContainerInterestBindingState,
): ContainerInterestBindingStatus {
  switch (state.status) {
    case "awaiting-tree":
      return ContainerInterestBindingStatus.AWAITING_TREE;
    case "declared":
      return ContainerInterestBindingStatus.DECLARED;
    case "unavailable":
      return ContainerInterestBindingStatus.UNAVAILABLE;
    case "stopped":
      return ContainerInterestBindingStatus.STOPPED;
  }
}

function toProtoEvent(
  event: ContainerInterestBindingEvent,
): ContainerInterestBindingEventKind {
  switch (event.type) {
    case "declaration-sent":
      return ContainerInterestBindingEventKind.DECLARATION_SENT;
    case "bind-failed":
      return ContainerInterestBindingEventKind.BIND_FAILED;
    case "scope-retired":
      return ContainerInterestBindingEventKind.SCOPE_RETIRED;
    case "stop":
      return ContainerInterestBindingEventKind.STOP;
  }
}

function decodeEffect(
  effect: CoreContainerInterestBindingEffect,
): ContainerInterestBindingEffect {
  switch (effect) {
    case CoreContainerInterestBindingEffect.NONE:
      return "none";
    case CoreContainerInterestBindingEffect.REBIND:
      return "rebind";
    case CoreContainerInterestBindingEffect.CLOSE_SOCKET:
      return "close-socket";
    case CoreContainerInterestBindingEffect.MARK_UNAVAILABLE:
      return "mark-unavailable";
    default:
      throw new Error(
        `@tearleads/core returned unexpected ContainerInterestBindingEffect: ${String(effect)}`,
      );
  }
}

function decodeState(
  status: ContainerInterestBindingStatus,
  scope: DomainScope | null,
): ContainerInterestBindingState {
  switch (status) {
    case ContainerInterestBindingStatus.STOPPED:
      return { status: "stopped" };
    case ContainerInterestBindingStatus.AWAITING_TREE:
      if (!scope) throw new Error("Missing DomainScope for awaiting-tree");
      return { scope, status: "awaiting-tree" };
    case ContainerInterestBindingStatus.DECLARED:
      if (!scope) throw new Error("Missing DomainScope for declared");
      return { scope, status: "declared" };
    case ContainerInterestBindingStatus.UNAVAILABLE:
      if (!scope) throw new Error("Missing DomainScope for unavailable");
      return { scope, status: "unavailable" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ContainerInterestBindingStatus: ${String(status)}`,
      );
  }
}

export function transitionContainerInterestBinding(
  state: ContainerInterestBindingState,
  event: ContainerInterestBindingEvent,
): ContainerInterestBindingTransition {
  const currentScope = state.status === "stopped" ? null : state.scope;
  const response =
    getRustRuntimeViewModelClient().transitionContainerInterestBinding({
      canRebind: event.type === "scope-retired" ? event.canRebind : false,
      eventKind: toProtoEvent(event),
      nextScopeDiffers:
        event.type === "scope-retired" &&
        currentScope !== null &&
        event.nextScope !== currentScope,
      sameScope:
        event.type !== "stop" &&
        currentScope !== null &&
        event.scope === currentScope,
      socketOpen: event.type === "scope-retired" ? event.socketOpen : false,
      status: toProtoStatus(state),
    });
  const effect = decodeEffect(response.effect);
  if (!response.changed) return { effect, state };
  const nextScope =
    response.useNextScope && event.type === "scope-retired"
      ? event.nextScope
      : currentScope;
  return {
    effect,
    state: decodeState(response.status, nextScope),
  };
}
