import {
  parseWsClientDeclaration,
  serializeWsServerMessage,
} from "@tearleads/validators/realtime";
import { ContainerInterestDependencies } from "./containerInterestDependencies";
import {
  principalInterestKey,
  type VerifiedContainerInterest,
} from "./containerInterestTypes";
import {
  hintContainerIds,
  hintCoverageKey,
  type PublishedHintEvent,
  resolveHintPaths,
  scopeHintToInterest,
} from "./hintScoping";
import {
  MOVED_CONTAINER_TTL_MS,
  MovedContainerMemory,
} from "./movedContainerMemory";
import { parsePublishedRealtimeEvent } from "./publishedRealtimeEvents";
import {
  closeSafely,
  isSameSession,
  sendSafely,
  sessionKey,
  socketSessionKey,
  type WsConnection,
} from "./wsConnection";
import {
  type OrganizationInterestDeclaration,
  WsOrganizationRouter,
} from "./wsOrganizationRouting";

export type { WsConnection } from "./wsConnection";

/** The close frame sent to every socket of a session the router closes. */
export interface SessionClose {
  readonly code: number;
  readonly reason: string;
}

const SESSION_REVOKED_CLOSE: SessionClose = {
  code: 1008,
  reason: "Session revoked",
};
export const SESSION_ENDED_CLOSE: SessionClose = {
  code: 1008,
  reason: "Session ended",
};
/** The session store could not confirm the session in time; retry later. */
export const SESSION_UNVERIFIED_CLOSE: SessionClose = {
  code: 1013,
  reason: "Session unverified",
};

/**
 * A requested interest change. The gateway authorizes it before indexing it.
 * Null for malformed or unrelated messages.
 */
export type AppliedInterest = {
  readonly declarationId?: string | undefined;
  readonly kind: "replace" | "add" | "remove";
  readonly containerIds: string[];
  /** The membership list revision a full declaration's client holds. */
  readonly organizationMembershipsRevision?: string | undefined;
} | null;

type ClientMessageAction =
  Exclude<AppliedInterest, null> | OrganizationInterestDeclaration | null;

function containerInterestAction(
  kind: Exclude<AppliedInterest, null>["kind"],
  containerIds: string[],
  declarationId: string | undefined,
): Exclude<AppliedInterest, null> {
  return declarationId
    ? { containerIds, declarationId, kind }
    : { containerIds, kind };
}

function addToIndex<K>(
  index: Map<K, Set<WsConnection>>,
  key: K,
  ws: WsConnection,
): void {
  const existing = index.get(key);
  if (existing) {
    existing.add(ws);
    return;
  }
  index.set(key, new Set([ws]));
}

function removeFromIndex<K>(
  index: Map<K, Set<WsConnection>>,
  key: K,
  ws: WsConnection,
): void {
  const existing = index.get(key);
  if (!existing) {
    return;
  }
  existing.delete(ws);
  if (existing.size === 0) {
    index.delete(key);
  }
}

/**
 * Process-local websocket router. Every published event reaches the one
 * process (or realtime hub) holding sockets; this routes it to only the sockets
 * interested in the event's containers, reconstructing the minimal client
 * payload from the shared frame schemas. Malformed and unknown
 * published events fail closed and route nowhere. Socket handles never leave
 * the process.
 */
export interface WsEventRouterOptions {
  readonly movedContainerTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export class WsEventRouter {
  private readonly socketsBySessionKey = new Map<string, Set<WsConnection>>();
  private readonly socketsByUserId = new Map<string, Set<WsConnection>>();
  private readonly socketsByContainerId = new Map<string, Set<WsConnection>>();
  private readonly interestBySocket = new Map<WsConnection, Set<string>>();
  private readonly dependencies = new ContainerInterestDependencies();
  private readonly organizationRouter = new WsOrganizationRouter();
  private readonly movedContainers: MovedContainerMemory;
  private readonly now: () => number;

  constructor(options: WsEventRouterOptions = {}) {
    this.movedContainers = new MovedContainerMemory(
      options.movedContainerTtlMs ?? MOVED_CONTAINER_TTL_MS,
    );
    this.now = options.now ?? (() => Date.now());
  }

  open(ws: WsConnection): void {
    addToIndex(this.socketsBySessionKey, socketSessionKey(ws), ws);
    addToIndex(this.socketsByUserId, ws.data.userId, ws);
    if (!this.interestBySocket.has(ws)) {
      this.interestBySocket.set(ws, new Set());
    }
    this.organizationRouter.open(ws);
  }

  close(ws: WsConnection): void {
    this.dependencies.clear(ws);
    removeFromIndex(this.socketsBySessionKey, socketSessionKey(ws), ws);
    removeFromIndex(this.socketsByUserId, ws.data.userId, ws);
    const interest = this.interestBySocket.get(ws);
    if (interest) {
      for (const containerId of interest) {
        removeFromIndex(this.socketsByContainerId, containerId, ws);
      }
      this.interestBySocket.delete(ws);
    }
    this.organizationRouter.close(ws);
  }

  handleClientMessage(
    ws: WsConnection,
    rawMessage: string,
  ): ClientMessageAction {
    if (!this.isOpen(ws)) return null;
    const declaration = parseWsClientDeclaration(rawMessage);
    if (!declaration) {
      return null;
    }
    switch (declaration.type) {
      case "known_containers": {
        const containerIds = declaration.containerIds ?? [];
        const action = containerInterestAction(
          "replace",
          containerIds,
          declaration.declarationId,
        );
        const { organizationMembershipsRevision } = declaration;
        return organizationMembershipsRevision === undefined
          ? action
          : { ...action, organizationMembershipsRevision };
      }
      case "known_containers.add": {
        const containerIds = declaration.containerIds ?? [];
        return containerInterestAction(
          "add",
          containerIds,
          declaration.declarationId,
        );
      }
      case "known_containers.remove": {
        const containerIds = declaration.containerIds ?? [];
        return containerInterestAction(
          "remove",
          containerIds,
          declaration.declarationId,
        );
      }
      case "known_organizations": {
        // All interest declarations require gateway authorization before indexing.
        const action: OrganizationInterestDeclaration = {
          declarationId: declaration.declarationId,
          kind: "organization-replace",
          organizationId: declaration.organizationIds[0] ?? null,
        };
        const { readModelCursor } = declaration;
        return readModelCursor === undefined
          ? action
          : { ...action, readModelCursor };
      }
    }
  }

  isOpen(ws: WsConnection): boolean {
    return this.interestBySocket.has(ws);
  }

  applyAuthorizedContainerInterest(
    ws: WsConnection,
    action: Exclude<AppliedInterest, null>,
    proofs: readonly VerifiedContainerInterest[],
  ): void {
    if (!this.isOpen(ws)) return;
    if (action.kind === "replace") this.dependencies.clear(ws);
    // A new refusal supersedes an earlier grant even if its revocation hint
    // was lost. Remove requested additions before installing the verified set.
    if (action.kind === "add") this.removeInterest(ws, action.containerIds);
    for (const proof of proofs) this.dependencies.set(ws, proof);
    ws.stateChanged?.();
    const verifiedIds = proofs.map((proof) => proof.containerId);
    switch (action.kind) {
      case "replace":
        this.replaceInterest(ws, verifiedIds);
        break;
      case "add":
        this.addInterest(ws, verifiedIds);
        break;
      case "remove":
        this.removeInterest(ws, action.containerIds);
        break;
    }
  }

  /**
   * Apply a gateway-authorized organization declaration. A null organization
   * clears interest immediately. Closed sockets are absent from the interest
   * map, so a late authorization result cannot re-index one after close.
   */
  applyAuthorizedOrganizationInterest(
    ws: WsConnection,
    organizationId: string | null,
  ): void {
    this.organizationRouter.applyAuthorizedInterest(ws, organizationId);
    ws.stateChanged?.();
  }

  /** Route one published event to the sockets it concerns. */
  routeServerEvent(rawMessage: string): void {
    const event = parsePublishedRealtimeEvent(rawMessage);
    if (!event) {
      return;
    }
    switch (event.type) {
      case "session_revoked":
        this.closeSession(event.userId, event.sessionId, SESSION_REVOKED_CLOSE);
        return;
      case "access_changed":
        this.handleAccessChanged(event.containerId);
        return;
      case "principal_access_changed":
        this.handleAccessChanged(principalInterestKey(event));
        return;
      case "organization_read_model_changed":
        this.organizationRouter.routeReadModelChanged(event);
        return;
      default:
        if (
          event.type === "container_mutation_created" &&
          event.eventType === "container.move" &&
          event.ancestorIds !== undefined
        ) {
          this.movedContainers.remember(
            event.containerId,
            event.ancestorIds,
            event.updatedAt,
            this.now(),
          );
        }
        this.routeHint(event);
        if (event.type === "container_mutation_created")
          this.routePathChanged(event.containerId);
    }
  }

  /**
   * A container mutation moves the manifest every dependent subscription cites
   * (writer projections embed the ancestor path). Grants, rekeys, and recites
   * no longer evict those dependents, and a socket granted directly at a
   * descendant never receives the ancestor's own hint, so tell each dependent
   * socket which of its held containers now cite a stale manifest. Invalidation
   * only: nothing is evicted, and the frame names only ids the socket holds.
   */
  private routePathChanged(mutatedContainerId: string): void {
    const affected = new Map<WsConnection, string[]>();
    for (const { ws, containerId } of this.dependencies.affected(
      mutatedContainerId,
    )) {
      if (containerId === mutatedContainerId) continue;
      const ids = affected.get(ws) ?? [];
      ids.push(containerId);
      affected.set(ws, ids);
    }
    for (const [ws, containerIds] of affected)
      sendSafely(
        ws,
        serializeWsServerMessage({
          containerIds,
          type: "container_path_changed",
        }),
      );
  }

  private routeHint(event: PublishedHintEvent): void {
    const resolved = resolveHintPaths(event, this.movedContainers, this.now());
    if (!resolved) {
      return;
    }
    // Resolve recipients before serializing. Most events have no interested
    // socket; returning early there skips the reconstruction entirely on the
    // common no-recipient path.
    const recipients = this.recipientsForHint(resolved);
    if (recipients.size === 0) {
      return;
    }
    // The authoring session is identified by `origin` (added by the publisher
    // on the HTTP sync path). We skip that exact socket so the author does not
    // receive its own update echoed back over its own connection. Matching is
    // on (userId, sessionId) — globally unique — NOT a socket handle, because
    // the event was published by an HTTP request that never held the socket.
    // Per-SESSION, never per-user: the author's other devices/tabs are distinct
    // sessions and must still receive the event so they sync. Absent `origin`
    // means "exclude nobody" — every interested socket gets it.
    //
    // Each frame is scoped to the targets its recipient covers (directly held
    // or under a held subtree root on the published path), so a watcher of only
    // the destination never learns the source of a move and a single-container
    // document subscriber never learns other links. Recipients with the same
    // effective coverage share one serialization.
    const origin = resolved.origin ?? null;
    const frames = new Map<string, string | null>();
    for (const ws of recipients) {
      if (origin && isSameSession(ws, origin)) {
        continue;
      }
      const interest = this.interestBySocket.get(ws);
      if (!interest) continue;
      const frame = this.cachedScopedFrame(resolved, interest, frames);
      if (frame !== null) {
        sendSafely(ws, frame);
      }
    }
  }

  private cachedScopedFrame(
    resolved: PublishedHintEvent,
    interest: ReadonlySet<string>,
    frames: Map<string, string | null>,
  ): string | null {
    const key = hintCoverageKey(resolved, interest);
    const cached = frames.get(key);
    if (cached !== undefined) return cached;
    const hint = scopeHintToInterest(resolved, interest);
    const frame = hint === null ? null : serializeWsServerMessage(hint);
    frames.set(key, frame);
    return frame;
  }

  /** Evict only subscriptions whose verified read path depends on this head. */
  private handleAccessChanged(ancestorId: string): void {
    const affected = new Map<WsConnection, string[]>();
    for (const { ws, containerId } of this.dependencies.affected(ancestorId)) {
      const ids = affected.get(ws) ?? [];
      ids.push(containerId);
      affected.set(ws, ids);
      this.removeInterest(ws, [containerId]);
    }
    for (const [ws, containerIds] of affected)
      sendSafely(
        ws,
        serializeWsServerMessage({ containerIds, type: "resync_required" }),
      );
  }

  /** Closes every socket of a session that was revoked, ended or lapsed. */
  closeSession(
    userId: string,
    sessionId: string,
    close: SessionClose = SESSION_ENDED_CLOSE,
  ): void {
    const sockets = this.socketsBySessionKey.get(sessionKey(userId, sessionId));
    if (!sockets) {
      return;
    }

    for (const ws of [...sockets]) {
      closeSafely(ws, close.code, close.reason);
      this.close(ws);
    }
  }

  // Test/diagnostics: number of sockets currently interested in a container.
  interestedSocketCount(containerId: string): number {
    return this.socketsByContainerId.get(containerId)?.size ?? 0;
  }

  /** The verified container ids currently indexed for one open socket. */
  interestOf(ws: WsConnection): string[] {
    return [...(this.interestBySocket.get(ws) ?? [])];
  }

  /** Server-verified dependency paths, retained across a hub hibernation. */
  snapshotProofs(ws: WsConnection): VerifiedContainerInterest[] {
    return this.dependencies.snapshot(ws);
  }

  /** Every socket currently open on this process. */
  openSockets(): WsConnection[] {
    return [...this.interestBySocket.keys()];
  }

  private recipientsForHint(event: PublishedHintEvent): Set<WsConnection> {
    const recipients = new Set<WsConnection>();
    const containerIds = hintContainerIds(event);
    if (containerIds.length > 0) {
      for (const containerId of containerIds) {
        for (const ws of this.socketsByContainerId.get(containerId) ?? []) {
          recipients.add(ws);
        }
      }
      return recipients;
    }

    // No container scope (e.g. user_registered): fall back to user scope so the
    // event reaches that user's own connected sockets and no one else's.
    if (
      event.type === "organization_memberships_changed" ||
      event.type === "shared_with_you" ||
      event.type === "user_registered"
    ) {
      for (const ws of this.socketsByUserId.get(event.userId) ?? []) {
        recipients.add(ws);
      }
    }
    return recipients;
  }

  private replaceInterest(ws: WsConnection, containerIds: string[]): void {
    const previous = this.interestBySocket.get(ws);
    if (previous) {
      for (const containerId of previous) {
        removeFromIndex(this.socketsByContainerId, containerId, ws);
      }
    }
    const next = new Set(containerIds);
    this.interestBySocket.set(ws, next);
    for (const containerId of next) {
      addToIndex(this.socketsByContainerId, containerId, ws);
    }
  }

  private addInterest(ws: WsConnection, containerIds: string[]): void {
    const interest = this.interestBySocket.get(ws) ?? new Set<string>();
    this.interestBySocket.set(ws, interest);
    for (const containerId of containerIds) {
      if (!interest.has(containerId)) {
        interest.add(containerId);
        addToIndex(this.socketsByContainerId, containerId, ws);
      }
    }
  }

  private removeInterest(ws: WsConnection, containerIds: string[]): void {
    const interest = this.interestBySocket.get(ws);
    if (!interest) {
      return;
    }
    for (const containerId of containerIds) {
      this.dependencies.remove(ws, containerId);
      if (interest.delete(containerId)) {
        ws.stateChanged?.();
        removeFromIndex(this.socketsByContainerId, containerId, ws);
      }
    }
  }
}
