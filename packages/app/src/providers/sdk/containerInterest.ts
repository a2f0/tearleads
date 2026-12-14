import type { Tearleads } from "@tearleads/client-sdk";
import {
  MAX_WS_INTEREST_CONTAINER_IDS,
  serializeWsClientDeclaration,
  type WsClientDeclaration,
} from "@tearleads/validators/realtime";
import { ContainerInterestAcknowledgments } from "./containerInterestAcknowledgments";

type ContainerDeclarationType = Exclude<
  WsClientDeclaration,
  { type: "known_organizations" }
>["type"];

export interface ContainerInterestDeclaration {
  readonly acknowledge: (
    declarationId: string,
    acceptedIds: readonly string[],
  ) => boolean;
  /**
   * The initial acknowledgement is outstanding: the declaration is sent, or
   * waits for the local tree to load before it sends.
   */
  readonly awaitingInitialAcknowledgement: () => boolean;
  readonly stop: () => void;
  readonly sync: () => void;
  readonly invalidate: (containerId: string) => void;
  readonly retryRefused: () => void;
}

let nextDeclarationId = 0;

function diffInterest(
  current: ReadonlySet<string>,
  declared: ReadonlySet<string>,
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  for (const id of current) {
    if (!declared.has(id)) added.push(id);
  }
  const removed: string[] = [];
  for (const id of declared) {
    if (!current.has(id)) removed.push(id);
  }
  return { added, removed };
}

/**
 * Select the subtree roots this client declares to the realtime hub in
 * priority order so top-level roots are never displaced by >256 nested shares
 * or orphaned nodes:
 *   1. Top-level roots (`parentId === null || parentId === undefined`)
 *   2. Directly granted nested roots (`rootLaneMember === true`)
 *   3. Orphaned nodes whose parent is absent from the local snapshot
 */
function selectDeclaredRootIds(
  nodes: ReadonlyArray<{
    readonly id: string;
    readonly parentId?: string | null | undefined;
    readonly rootLaneMember?: boolean | undefined;
  }>,
): Set<string> {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const topLevel: string[] = [];
  const directNested: string[] = [];
  const orphaned: string[] = [];
  for (const node of nodes) {
    if (node.parentId === null || node.parentId === undefined) {
      topLevel.push(node.id);
    } else if (node.rootLaneMember === true) {
      directNested.push(node.id);
    } else if (!nodeIds.has(node.parentId)) {
      orphaned.push(node.id);
    }
  }
  const roots = new Set<string>();
  for (const id of [...topLevel, ...directNested, ...orphaned]) {
    roots.add(id);
    if (roots.size >= MAX_WS_INTEREST_CONTAINER_IDS) break;
  }
  return roots;
}

const INACTIVE_DECLARATION: ContainerInterestDeclaration = {
  acknowledge: () => false,
  awaitingInitialAcknowledgement: () => false,
  invalidate: () => undefined,
  retryRefused: () => undefined,
  stop: () => undefined,
  sync: () => undefined,
};

export interface ContainerInterestAcknowledgementInfo {
  readonly acceptedCount: number;
  readonly initial: boolean;
  readonly refusedCount: number;
  readonly totalCount: number;
}

export interface ContainerInterestDeclarationOptions {
  /** Called once a matching `known_containers_ack` is reconciled. */
  readonly onAcknowledged?: (
    info: ContainerInterestAcknowledgementInfo,
  ) => void;
  /** Called once the first `known_containers` frame is written to the socket. */
  readonly onDeclared?: () => void;
  /** Called if `deviceFirst.open()` fails when opening the container store. */
  readonly onUnavailable?: () => void;
  /**
   * The revision of the membership list the scope holds, read when the full
   * declaration is sent. Naming it asks the acknowledgement whether that list
   * is still current; a scope holding none sends no revision and reads the
   * list after the acknowledgement.
   */
  readonly heldMembershipsRevision?: () => string | undefined;
}

function resolveContainerInterestStore(tearleads: Tearleads) {
  try {
    return tearleads.deviceFirst.open().containerStore;
  } catch (error) {
    try {
      tearleads.logError?.(
        "Failed to open container interest store for server events",
        error,
      );
    } catch {
      // Keep logger failures from masking container-interest unavailability.
    }
    return null;
  }
}

type InterestTree = NonNullable<
  ReturnType<typeof resolveContainerInterestStore>
>;

export function startContainerInterestDeclaration(
  sdk: Tearleads,
  ws: WebSocket,
  options?: ContainerInterestDeclarationOptions,
): ContainerInterestDeclaration {
  const tree = resolveContainerInterestStore(sdk);
  if (!tree) {
    options?.onUnavailable?.();
    return INACTIVE_DECLARATION;
  }
  return declareInterest(ws, tree, options);
}

// The revision only spares a request: a host that cannot read it declares
// without one rather than not at all.
function heldMembershipsRevision(
  options: ContainerInterestDeclarationOptions | undefined,
): string | undefined {
  try {
    return options?.heldMembershipsRevision?.();
  } catch {
    return undefined;
  }
}

function sendContainerDeclaration(
  ws: WebSocket,
  acknowledgments: ContainerInterestAcknowledgments,
  treeGeneration: number,
  type: ContainerDeclarationType,
  containerIds: readonly string[],
  options: ContainerInterestDeclarationOptions | undefined,
): string | null {
  if (ws.readyState !== WebSocket.OPEN) return null;
  const bounded = containerIds.slice(0, MAX_WS_INTEREST_CONTAINER_IDS);
  const declarationId = `container-interest-${nextDeclarationId++}`;
  acknowledgments.register(declarationId, bounded, treeGeneration);
  // Only the full declaration names the membership list the scope holds.
  const organizationMembershipsRevision =
    type === "known_containers" ? heldMembershipsRevision(options) : undefined;
  ws.send(
    serializeWsClientDeclaration(
      type === "known_containers" && organizationMembershipsRevision
        ? {
            type,
            containerIds: bounded,
            declarationId,
            organizationMembershipsRevision,
          }
        : { type, containerIds: bounded, declarationId },
    ),
  );
  return declarationId;
}

function sendInterestDiff(
  current: ReadonlySet<string>,
  declared: ReadonlySet<string>,
  send: (
    type: ContainerDeclarationType,
    containerIds: readonly string[],
  ) => string | null,
): void {
  const { added, removed } = diffInterest(current, declared);
  // Free server-side slots before adding replacements when near the 256 cap.
  if (removed.length > 0) send("known_containers.remove", removed);
  if (added.length > 0) send("known_containers.add", added);
}

function notifyInterestAcknowledged(
  options: ContainerInterestDeclarationOptions | undefined,
  info: ContainerInterestAcknowledgementInfo,
): void {
  options?.onAcknowledged?.(info);
}

function declareInterest(
  ws: WebSocket,
  tree: Pick<InterestTree, "getSnapshot" | "subscribe">,
  options?: ContainerInterestDeclarationOptions,
): ContainerInterestDeclaration {
  let declared = new Set<string>();
  const acknowledgments = new ContainerInterestAcknowledgments();
  let treeGeneration = 0;
  let initialAcknowledged = false;
  let initialDeclarationId: string | null = null;
  let stopped = false;
  let syncRequested = false;

  const send = (
    type: ContainerDeclarationType,
    containerIds: readonly string[],
  ): string | null =>
    sendContainerDeclaration(
      ws,
      acknowledgments,
      treeGeneration,
      type,
      containerIds,
      options,
    );

  const syncInterest = (): void => {
    if (stopped) return;
    // Wait for the current round, then diff the latest tree once. A bulk crawl
    // can emit hundreds of snapshots while signed authorization is pending.
    if (acknowledgments.hasPending) {
      syncRequested = true;
      return;
    }
    syncRequested = false;
    const snapshot = tree.getSnapshot();
    // A cold tree starts as ready=false/nodes=[]. Declaring that placeholder
    // would clear the reconnect barrier before the real tree is covered.
    if (!snapshot.ready) return;
    const current = selectDeclaredRootIds(snapshot.nodes);
    if (!initialAcknowledged) {
      const declarationId = send("known_containers", [...current]);
      if (declarationId) {
        declared = current;
        initialDeclarationId = declarationId;
        options?.onDeclared?.();
      }
      return;
    }
    sendInterestDiff(current, declared, send);
    declared = current;
  };

  syncInterest();
  const unsubscribe = tree.subscribe(() => {
    treeGeneration++;
    syncInterest();
  });
  return {
    acknowledge: (declarationId, acceptedIds) => {
      if (stopped) return false;
      const result = acknowledgments.apply(
        declarationId,
        acceptedIds,
        declared,
        treeGeneration,
      );
      if (!result.processed) return false;
      const initial =
        !initialAcknowledged && declarationId === initialDeclarationId;
      if (initial) initialAcknowledged = true;
      notifyInterestAcknowledged(options, {
        acceptedCount: acceptedIds.length,
        initial,
        refusedCount: result.refusedCount,
        totalCount: declared.size,
      });
      // A tree change may have made a refused ID available while its request
      // was pending. Retry once for that change, never just because of denial.
      if (result.retry || syncRequested) syncInterest();
      return initial;
    },
    awaitingInitialAcknowledgement: () => !stopped && !initialAcknowledged,
    retryRefused: () => {
      if (stopped) return;
      // Keep accepted and pending IDs declared. A pending refusal observes
      // this generation and retries after its acknowledgment, preserving the
      // initial connection barrier instead of sending another full replace.
      treeGeneration++;
      if (initialAcknowledged) syncInterest();
    },
    invalidate: (containerId) => {
      declared.delete(containerId);
      acknowledgments.invalidate(containerId);
    },
    stop: () => {
      stopped = true;
      acknowledgments.stop();
      unsubscribe();
    },
    sync: syncInterest,
  };
}
