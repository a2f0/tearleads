import { expect, spyOn } from "bun:test";
import type { ServerWebSocket } from "bun";
import * as sentry from "../../../src/diagnostics/sentry";
import { ContainerInterestQueries } from "../../../src/realtime/containerInterestQueries";
import type { RevalidationScheduleOptions } from "../../../src/realtime/containerInterestRevalidation";
import type { VerifiedContainerInterest } from "../../../src/realtime/containerInterestTypes";
import type { PublishedRealtimeEvent } from "../../../src/realtime/publishedRealtimeEvents";
import { createRealtimeGateway } from "../../../src/realtime/realtimeGateway";
import type { WsConnection } from "../../../src/realtime/wsConnection";
import type { WebSocketTicketIdentity } from "../../../src/realtime/wsIdentity";
import type { WsEventRouter } from "../../../src/realtime/wsRouting";
import { publishContainerMutationCreated } from "../../../src/routes/containers/mutationEvents";
import type { SessionData } from "../../../src/validators/session";
import {
  CONTAINER,
  fixture,
  OTHER,
  virtualClock,
} from "../realtimeContainerAuthorization";
import { type FakeSocket, fakeSocket } from "../wsRouting";

export const DEFAULT_ORGANIZATION_ID = "00000000-0000-4000-8000-00000000000a";
export const DEFAULT_USER_ID = "10000000-0000-4000-8000-00000000000a";
export const DEFAULT_ORG_DECLARATION_ID = "organization-interest-a";
export const DEFAULT_ORG_CURSOR = "eyJ2ZXJzaW9uIjo2fQ";

export function asServerSocket(
  ws: FakeSocket,
): ServerWebSocket<WebSocketTicketIdentity> {
  return ws as unknown as ServerWebSocket<WebSocketTicketIdentity>;
}

export async function flushAsyncRouting(turns = 1): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function createFakeRealtimeBus() {
  const listeners = new Set<(message: string) => void>();
  return {
    async publish(event: Record<string, unknown>): Promise<void> {
      const message = JSON.stringify(event);
      for (const listener of [...listeners]) {
        try {
          listener(message);
        } catch (error) {
          console.error("Error in fake bus listener:", error);
        }
      }
    },
    subscribe(listener: (message: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function createTestSessionData(
  userId: string,
  sessionId: string,
): SessionData {
  return {
    createdAt: 1,
    fingerprint: "f".repeat(64),
    id: sessionId,
    ipAddresses: [],
    lastActiveAt: 1,
    lastActiveIp: null,
    twoFactorRequiredOrganizationIds: [],
    twoFactorVerified: false,
    userId,
  };
}

export function createOrganizationGatewayHarness(options: {
  readonly authorizeOrganizationAccess?: (
    userId: string,
    organizationId: string,
  ) => Promise<boolean>;
  readonly organizationAuthorizationTimeoutMs?: number;
  readonly router?: WsEventRouter;
  readonly start?: boolean;
}) {
  const bus = createFakeRealtimeBus();
  const gateway = createRealtimeGateway({
    ...(options.authorizeOrganizationAccess
      ? { authorizeOrganizationAccess: options.authorizeOrganizationAccess }
      : {}),
    ...(options.organizationAuthorizationTimeoutMs === undefined
      ? {}
      : {
          organizationAuthorizationTimeoutMs:
            options.organizationAuthorizationTimeoutMs,
        }),
    ...(options.router ? { router: options.router } : {}),
    subscribe: bus.subscribe,
  });
  if (options.start !== false) {
    gateway.start();
  }
  return {
    bus,
    declareOrganizations(
      ws: ServerWebSocket<WebSocketTicketIdentity>,
      organizationIds: readonly string[],
      declarationId = DEFAULT_ORG_DECLARATION_ID,
    ) {
      return gateway.websocket.message(
        ws,
        JSON.stringify({
          type: "known_organizations",
          declarationId,
          organizationIds,
        }),
      );
    },
    gateway,
    openSocket(userId = DEFAULT_USER_ID, sessionId = "session-a") {
      const socket = fakeSocket(userId, sessionId);
      const ws = asServerSocket(socket);
      gateway.websocket.open(ws);
      return { socket, ws };
    },
    publishOrganizationChange(
      recipientUserIds: readonly string[],
      organizationId = DEFAULT_ORGANIZATION_ID,
      cursor = DEFAULT_ORG_CURSOR,
    ) {
      return bus.publish({
        type: "organization_read_model_changed",
        organizationId,
        cursor,
        recipientUserIds,
      });
    },
    sentFrames(socket: FakeSocket): Array<Record<string, unknown>> {
      return socket.sent.map(
        (message) => JSON.parse(message) as Record<string, unknown>,
      );
    },
    stop() {
      gateway.stop();
    },
  };
}

export function expectedAuthorizedOrgChangeFrames(
  declarationId = DEFAULT_ORG_DECLARATION_ID,
  organizationId = DEFAULT_ORGANIZATION_ID,
  cursor = DEFAULT_ORG_CURSOR,
) {
  return [
    {
      type: "known_organizations_ack",
      declarationId,
      organizationId,
      authorized: true,
    },
    {
      type: "organization_read_model_changed",
      organizationId,
      cursor,
    },
  ];
}

export function resyncFrames(sent: ReadonlyArray<Record<string, unknown>>) {
  return sent.filter(
    (frame) => Reflect.get(frame, "type") === "resync_required",
  );
}

export function expectEvictedContainers(
  f: ReturnType<typeof fixture>,
  evictedIds: readonly string[],
  expectedResyncIds: readonly string[] = evictedIds,
  keptIds: readonly string[] = [],
): void {
  for (const id of evictedIds) {
    expect(f.router.interestedSocketCount(id)).toBe(0);
  }
  for (const id of keptIds) {
    expect(f.router.interestedSocketCount(id)).toBe(1);
  }
  expect(resyncFrames(f.sent)).toEqual([
    { type: "resync_required", containerIds: expectedResyncIds },
  ]);
  expect(f.closed).toEqual([]);
}

export async function withSentryErrorCapture<T>(
  run: (
    capture: ReturnType<typeof spyOn<typeof sentry, "captureApiError">>,
  ) => Promise<T>,
): Promise<T> {
  const capture = spyOn(sentry, "captureApiError").mockImplementation(
    () => undefined,
  );
  try {
    return await run(capture);
  } finally {
    capture.mockRestore();
  }
}

/** Deterministic clock and timer source shared by ticks and proof deadlines. */
export function createDeadlineClock() {
  const clock = virtualClock();
  return {
    now: clock.now,
    pending: clock.pending,
    schedule: clock.schedule,
    async advanceTo(target: number): Promise<void> {
      const delta = target - clock.now();
      if (delta > 0) {
        await clock.advance(delta);
      }
      await flushAsyncRouting();
    },
  };
}

export function createGatedAuthorizationFixture(
  options: {
    readonly onCall?: (userId: string, ids: string[]) => void;
    readonly onSubsequentCall?: (
      userId: string,
      ids: string[],
    ) => Promise<string[]>;
    readonly paths?: Readonly<Record<string, string[]>>;
    readonly principalKeys?: readonly string[];
  } = {},
) {
  const started = Promise.withResolvers<void>();
  const authorization = Promise.withResolvers<string[]>();
  let calls = 0;
  const f = fixture({
    ...(options.paths ? { paths: options.paths } : {}),
    ...(options.principalKeys ? { principalKeys: options.principalKeys } : {}),
    authorize: (userId, ids) => {
      options.onCall?.(userId, ids);
      started.resolve();
      calls += 1;
      if (calls === 1) {
        return authorization.promise;
      }
      if (options.onSubsequentCall) {
        return options.onSubsequentCall(userId, ids);
      }
      return Promise.resolve([]);
    },
  });
  return {
    authorization,
    calls: () => calls,
    f,
    started,
  };
}

export function createDelayedReadableFixture(options: {
  readonly blockOnCall: number;
  readonly initialReadable?: readonly string[];
  readonly revalidation?: RevalidationScheduleOptions;
  readonly timeoutMs?: number;
}) {
  let readable = new Set(options.initialReadable ?? [CONTAINER, OTHER]);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const f = fixture({
    ...(options.revalidation ? { revalidation: options.revalidation } : {}),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    authorize: async (_user, ids) => {
      const granted = ids.filter((id) => readable.has(id));
      calls += 1;
      if (calls === options.blockOnCall) {
        await release.promise;
      }
      return granted;
    },
  });
  return {
    calls: () => calls,
    f,
    release,
    setReadable(ids: readonly string[]) {
      readable = new Set(ids);
    },
  };
}

export function createToggleableDeadlineFixture(options: {
  readonly intervalMs: number;
  readonly maxProofAgeMs: number;
  readonly onAuthorize?: (now: number) => void;
}) {
  const clock = createDeadlineClock();
  let failing = false;
  const f = fixture({
    revalidation: {
      intervalMs: options.intervalMs,
      random: () => 1,
      maxProofAgeMs: options.maxProofAgeMs,
      now: clock.now,
      schedule: clock.schedule,
    },
    authorize: async (_user, ids) => {
      options.onAuthorize?.(clock.now());
      if (failing) throw new Error("Container authorization timed out");
      return ids;
    },
  });
  return {
    clock,
    f,
    setFailing(next: boolean) {
      failing = next;
    },
  };
}

export function createManualClockFixture(options: {
  readonly authorize: (
    userId: string,
    ids: string[],
    now: number,
  ) => Promise<string[]>;
  readonly maxProofAgeMs?: number;
}) {
  let now = 0;
  const f = fixture({
    revalidation: {
      intervalMs: 0,
      maxProofAgeMs: options.maxProofAgeMs ?? 30,
      now: () => now,
    },
    authorize: (userId, ids) => options.authorize(userId, ids, now),
  });
  return {
    f,
    async reconnectAt(at: number): Promise<void> {
      now = at;
      f.reconnect();
      await flushAsyncRouting();
    },
    setNow(at: number) {
      now = at;
    },
  };
}

export async function publishContainerMutationToFixture(input: {
  readonly eventType: "container.grant" | "container.move" | "container.revoke";
  readonly f: ReturnType<typeof fixture>;
  readonly grant?: { readonly subjectId: string; readonly subjectType: "user" };
  readonly parentId: string | null;
  readonly previousParentId?: string;
  readonly responseContainerId: string;
  readonly updatedAt: string;
}): Promise<PublishedRealtimeEvent[]> {
  const published: PublishedRealtimeEvent[] = [];
  await publishContainerMutationCreated({
    expectedEventType: input.eventType,
    origin: { sessionId: "author", userId: "owner" },
    ...(input.previousParentId === undefined
      ? {}
      : { previousParentId: input.previousParentId }),
    publish: async (event) => {
      published.push(event);
      input.f.publish(event);
    },
    request: {
      body: {
        eventType: input.eventType,
        ...(input.grant ? { grant: input.grant } : {}),
      },
    },
    response: {
      containerId: input.responseContainerId,
      parentId: input.parentId,
      updatedAt: input.updatedAt,
    },
  });
  return published;
}

const DEFAULT_QUERY_WS = {
  data: { userId: "user", sessionId: "session" },
} as unknown as WsConnection;

function verifiedProofs(ids: string[]): VerifiedContainerInterest[] {
  return ids.map((containerId) => ({
    containerId,
    pathContainerIds: [containerId],
    principalKeys: [],
  }));
}

export function createHeldContainerQueriesHarness(timeoutMs = 1_000) {
  const held = Promise.withResolvers<void>();
  let calls = 0;
  const queries = new ContainerInterestQueries(async (_user, ids) => {
    calls += 1;
    if (calls === 1) await held.promise;
    return verifiedProofs(ids);
  }, timeoutMs);
  const installed: string[] = [];
  return {
    calls: () => calls,
    held,
    installed,
    queries,
    run(label?: string) {
      return queries.run(
        DEFAULT_QUERY_WS,
        [CONTAINER],
        () => true,
        () => {
          if (label !== undefined) {
            installed.push(label);
          }
        },
      );
    },
  };
}
