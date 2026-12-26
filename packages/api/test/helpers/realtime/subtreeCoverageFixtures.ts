import type { RevalidationScheduleOptions } from "../../../src/realtime/containerInterestRevalidation";
import type { VerifiedContainerInterest } from "../../../src/realtime/containerInterestTypes";
import { createRealtimeGateway } from "../../../src/realtime/realtimeGateway";
import type { GatewaySocket } from "../../../src/realtime/wsConnection";

function repeatedHexUuid(digit: string): string {
  return `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
}

function edgeUuid(group: number, item: number): string {
  return `${group}0000000-0000-4000-8000-00000000000${item}`;
}

export const SUBTREE_IDS = {
  rootA: repeatedHexUuid("1"),
  rootB: repeatedHexUuid("2"),
  parentA: repeatedHexUuid("3"),
  folderX: repeatedHexUuid("4"),
  descendantD: repeatedHexUuid("5"),
  directG: repeatedHexUuid("6"),
  doc1: repeatedHexUuid("7"),
  now: "2026-01-01T00:00:10.000Z",
} as const;

export const SUBTREE_EDGE_IDS = {
  rootA: edgeUuid(1, 1),
  rootB: edgeUuid(1, 2),
  rootC: edgeUuid(1, 3),
  parentA: edgeUuid(2, 1),
  parentB: edgeUuid(2, 2),
  folderX: edgeUuid(3, 1),
} as const;

export interface SubtreeWatcher {
  readonly frames: Record<string, unknown>[];
  readonly ws: GatewaySocket;
}

export type SubtreeWatcherTuple = readonly [
  label: string,
  containerIds: readonly string[],
];

function createSubtreeWatcherSocket(
  userId: string,
  sessionId: string,
): SubtreeWatcher {
  const frames: Record<string, unknown>[] = [];
  const ws: GatewaySocket = {
    close: () => undefined,
    data: { sessionId, userId },
    send: (raw) => {
      frames.push(JSON.parse(raw) as Record<string, unknown>);
    },
  };
  return { frames, ws };
}

export function createSubtreeCoverageHarness(
  options: {
    readonly authorizeContainerAccess?: (
      userId: string,
      ids: readonly string[],
    ) => Promise<VerifiedContainerInterest[]>;
    readonly clockStart?: number;
    readonly revalidation?: RevalidationScheduleOptions;
  } = {},
) {
  const hasInternalClock =
    options.clockStart !== undefined && options.revalidation === undefined;
  let clock = options.clockStart ?? 1_000;
  const revalidation =
    options.revalidation ??
    (hasInternalClock ? { intervalMs: 0, now: () => clock } : undefined);
  const gateway = createRealtimeGateway({
    authorizeContainerAccess:
      options.authorizeContainerAccess ??
      (async (_userId, ids) =>
        ids.map((id) => ({
          containerId: id,
          pathContainerIds: [id],
          principalKeys: [],
        }))),
    ...(revalidation ? { revalidation } : {}),
    subscribe: () => () => undefined,
    subscribeReconnect: () => () => undefined,
  });

  async function declareRoots(
    ws: GatewaySocket,
    containerIds: readonly string[],
  ) {
    await gateway.websocket.message(
      ws,
      JSON.stringify({
        containerIds,
        declarationId: `decl-${crypto.randomUUID()}`,
        type: "known_containers",
      }),
    );
  }

  async function openWatcher(
    userId: string,
    sessionId: string,
    containerIds: readonly string[],
  ): Promise<SubtreeWatcher> {
    const watcher = createSubtreeWatcherSocket(userId, sessionId);
    gateway.websocket.open(watcher.ws);
    await declareRoots(watcher.ws, containerIds);
    watcher.frames.length = 0;
    return watcher;
  }

  return {
    advanceClock(ms: number) {
      if (!hasInternalClock) {
        throw new Error(
          "advanceClock requires clockStart without custom revalidation",
        );
      }
      clock += ms;
    },
    clearFrames(...watchers: readonly SubtreeWatcher[]) {
      for (const watcher of watchers) {
        watcher.frames.length = 0;
      }
    },
    declareRoots,
    gateway,
    openWatcher,
    async openWatchers<const T extends readonly SubtreeWatcherTuple[]>(
      specs: T,
    ): Promise<{ [K in keyof T]: SubtreeWatcher }> {
      const watchers: SubtreeWatcher[] = [];
      for (const [label, containerIds] of specs) {
        watchers.push(
          await openWatcher(`user-${label}`, `sess-${label}`, containerIds),
        );
      }
      return watchers as unknown as { [K in keyof T]: SubtreeWatcher };
    },
    publishDocumentUpdate(input: {
      readonly containerIds: readonly string[];
      readonly containerPaths?: Readonly<Record<string, readonly string[]>>;
      readonly documentId: string;
      readonly updateIds: readonly string[];
    }) {
      return gateway.publish(
        JSON.stringify({
          containerIds: input.containerIds,
          ...(input.containerPaths
            ? { containerPaths: input.containerPaths }
            : {}),
          documentId: input.documentId,
          type: "document_update_created",
          updateIds: input.updateIds,
        }),
      );
    },
    publishEvent(event: Record<string, unknown>) {
      return gateway.publish(JSON.stringify(event));
    },
    publishMove(input: {
      readonly ancestorIds: readonly string[];
      readonly containerId: string;
      readonly parentId: string | null;
      readonly previousAncestorIds: readonly string[];
      readonly previousParentId: string;
      readonly updatedAt: string;
    }) {
      return gateway.publish(
        JSON.stringify({
          ancestorIds: input.ancestorIds,
          containerId: input.containerId,
          eventType: "container.move",
          parentId: input.parentId,
          previousAncestorIds: input.previousAncestorIds,
          previousParentId: input.previousParentId,
          type: "container_mutation_created",
          updatedAt: input.updatedAt,
        }),
      );
    },
    stop() {
      gateway.stop();
    },
  };
}
