import { expect, test } from "bun:test";
import {
  createGatedAuthorizationFixture,
  flushAsyncRouting,
  resyncFrames,
  withSentryErrorCapture,
} from "../../test/helpers/realtime/gatewayFixtures";
import {
  CONTAINER,
  fixture,
  OTHER,
} from "../../test/helpers/realtimeContainerAuthorization";

async function openSharedSessionTabs(f: ReturnType<typeof fixture>) {
  const second = { ...f.socket };
  await Promise.all([
    f.gateway.websocket.open(f.socket),
    f.gateway.websocket.open(second),
  ]);
  return second;
}

async function runGatedAccessChange(input: {
  readonly accessChangedId: string;
  readonly firstResolution: string[];
  readonly onSubsequentCall?: (
    userId: string,
    ids: string[],
  ) => Promise<string[]>;
  readonly paths?: Readonly<Record<string, string[]>>;
}) {
  const { authorization, calls, f, started } = createGatedAuthorizationFixture({
    ...(input.onSubsequentCall
      ? { onSubsequentCall: input.onSubsequentCall }
      : {}),
    ...(input.paths ? { paths: input.paths } : {}),
  });
  f.gateway.websocket.open(f.socket);
  const pending = f.declare();
  await started.promise;
  f.publish({ type: "access_changed", containerId: input.accessChangedId });
  authorization.resolve(input.firstResolution);
  await pending;
  return { calls: calls(), f };
}

test("denied declarations acknowledge processing without indexing inaccessible ids", async () => {
  const calls: string[][] = [];
  const f = fixture({
    authorize: async (_user, ids) => {
      calls.push(ids);
      return [];
    },
  });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  f.publish({
    type: "document_update_created",
    containerIds: [CONTAINER],
    documentId: "secret",
    updateIds: ["update"],
  });
  expect(calls).toEqual([[CONTAINER]]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.closed).toEqual([]);
  expect(f.sent).toContainEqual({
    type: "known_containers_ack",
    declarationId: "declaration",
    containerIds: [],
  });
  f.gateway.stop();
});

test("a socket receives no container hint before its own declaration", async () => {
  const calls: string[][] = [];
  const f = fixture({
    authorize: async (_user, ids) => {
      calls.push(ids);
      return ids;
    },
  });
  f.gateway.websocket.open(f.socket);
  const hint = {
    type: "document_update_created",
    containerIds: [CONTAINER],
    documentId: "document",
    updateIds: ["update"],
  };
  f.publish(hint);
  f.publish({
    type: "container_mutation_created",
    containerId: CONTAINER,
    eventType: "container.move",
    parentId: OTHER,
    previousParentId: null,
    updatedAt: "2026-09-13T00:00:00.000Z",
  });
  // Opening authorizes nothing and sends nothing: interest starts empty and
  // only the client's declaration fills it.
  expect(calls).toEqual([]);
  expect(f.sent).toEqual([]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  await f.declare("known_containers");
  expect(calls).toEqual([[CONTAINER]]);
  f.publish(hint);
  expect(f.sent.at(-1)).toMatchObject({
    type: "document_update_created",
    containerIds: [CONTAINER],
  });
  f.gateway.stop();
});

test("pending container authorization cannot index a closed socket", async () => {
  const { authorization, calls, f, started } =
    createGatedAuthorizationFixture();
  f.gateway.websocket.open(f.socket);
  const pending = f.declare();
  await started.promise;
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  f.gateway.websocket.close(f.socket);
  authorization.resolve([CONTAINER]);
  await pending;
  expect(calls()).toBe(1);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.sent).toEqual([]);
  f.gateway.stop();
});

test("a later remove wins over an in-flight add", async () => {
  const authorization = Promise.withResolvers<string[]>();
  const f = fixture({ authorize: () => authorization.promise });
  f.gateway.websocket.open(f.socket);
  const adding = f.declare();
  const removing = f.declare("known_containers.remove");
  authorization.resolve([CONTAINER]);
  await Promise.all([adding, removing]);
  await flushAsyncRouting();
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  f.gateway.stop();
});

test("ancestor changes invalidate in-flight authorization", async () => {
  const { calls, f } = await runGatedAccessChange({
    accessChangedId: OTHER,
    firstResolution: [CONTAINER],
    onSubsequentCall: async () => [],
    paths: { [CONTAINER]: [OTHER, CONTAINER] },
  });
  expect(calls).toBe(2);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.closed).toEqual([]);
  expect(f.sent.at(-1)).toEqual({
    type: "known_containers_ack",
    declarationId: "declaration",
    containerIds: [],
  });
  f.gateway.stop();
});

test("an unrelated access change preserves authorized interest", async () => {
  const f = fixture({ authorize: async (_user, ids) => ids });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  f.publish({ type: "access_changed", containerId: OTHER });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  expect(resyncFrames(f.sent)).toEqual([]);
  f.gateway.stop();
});

test("a mixed initial declaration filters revoked IDs and remains usable for reconciliation", async () => {
  const f = fixture({ authorize: async () => [OTHER] });
  f.gateway.websocket.open(f.socket);
  await f.declare("known_containers", [CONTAINER, OTHER]);
  expect(f.closed).toEqual([]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.router.interestedSocketCount(OTHER)).toBe(1);
  expect(f.sent.at(-1)).toEqual({
    type: "known_containers_ack",
    declarationId: "declaration",
    containerIds: [OTHER],
  });
  await f.declare("known_containers.remove", [CONTAINER]);
  expect(f.router.interestedSocketCount(OTHER)).toBe(1);
  f.gateway.stop();
});

test("ancestor eviction reaches descendants and does not affect an unrelated tenant", async () => {
  const f = fixture({
    paths: { [CONTAINER]: [OTHER, CONTAINER] },
    authorize: async (_user, ids) => ids,
  });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  const unrelatedId = "00000000-0000-4000-8000-000000000003";
  const unrelated = {
    ...f.socket,
    data: { userId: "unrelated", sessionId: "unrelated" },
  };
  f.gateway.websocket.open(unrelated);
  await f.declare("known_containers", [unrelatedId], unrelated);
  f.publish({ type: "access_changed", containerId: OTHER });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.router.interestedSocketCount(unrelatedId)).toBe(1);
  expect(resyncFrames(f.sent)).toEqual([
    { type: "resync_required", containerIds: [CONTAINER] },
  ]);
  f.gateway.stop();
});

test("unrelated access changes do not restart an in-flight authorization", async () => {
  const { calls, f } = await runGatedAccessChange({
    accessChangedId: OTHER,
    firstResolution: [CONTAINER],
  });
  expect(calls).toBe(1);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  f.gateway.stop();
});

test("authorization errors report and close without indexing or persistence", async () => {
  const failure = new Error("Unavailable authorization database");
  await withSentryErrorCapture(async (capture) => {
    const f = fixture({
      authorize: async () => {
        throw failure;
      },
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare();
      expect(capture).toHaveBeenCalledWith(
        failure,
        "background-error",
        "websocket.operation",
      );
      expect(f.closed).toEqual([1011]);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
      expect(f.sent).toEqual([]);
    } finally {
      f.gateway.stop();
    }
  });
});

test("a timed-out query cannot index late or multiply across session reconnects", async () => {
  const authorization = Promise.withResolvers<string[]>();
  let calls = 0;
  await withSentryErrorCapture(async (capture) => {
    const f = fixture({
      timeoutMs: 5,
      authorize: () => {
        calls++;
        return authorization.promise;
      },
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare();
      expect(f.closed).toEqual([1011]);
      expect(capture.mock.calls[0]?.[0]).toMatchObject({
        message: "Container authorization timed out",
      });
      const replacement = { ...f.socket };
      f.gateway.websocket.open(replacement);
      await f.declare("known_containers", [CONTAINER], replacement);
      expect(calls).toBe(1);
      expect(f.closed).toEqual([1011, 1011]);
      authorization.resolve([CONTAINER]);
      await flushAsyncRouting();
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
      expect(
        f.sent.some(
          (message) => Reflect.get(message, "type") === "known_containers_ack",
        ),
      ).toBe(false);
      const recovered = { ...f.socket };
      f.gateway.websocket.open(recovered);
      await f.declare("known_containers", [CONTAINER], recovered);
      expect(calls).toBe(2);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
    } finally {
      f.gateway.stop();
    }
  });
});

test("repeated relevant access changes have a bounded authorization retry budget", async () => {
  await withSentryErrorCapture(async () => {
    let calls = 0;
    const f = fixture({
      authorize: async (_user, ids) => {
        calls++;
        f.publish({ type: "access_changed", containerId: CONTAINER });
        return ids;
      },
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare();
      expect(calls).toBe(3);
      expect(f.closed).toEqual([1011]);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
    } finally {
      f.gateway.stop();
    }
  });
});

test("replacing a subscription replaces its verified ancestry", async () => {
  const formerParent = "00000000-0000-4000-8000-000000000003";
  const paths = { [CONTAINER]: [formerParent, CONTAINER] };
  const f = fixture({ paths, authorize: async (_user, ids) => ids });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  paths[CONTAINER] = [OTHER, CONTAINER];
  await f.declare("known_containers");
  f.publish({ type: "access_changed", containerId: formerParent });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  f.publish({ type: "access_changed", containerId: OTHER });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(resyncFrames(f.sent)).toHaveLength(1);
  f.gateway.stop();
});

test("two tabs sharing a session share identical pending authorization", async () => {
  const { authorization, calls, f, started } =
    createGatedAuthorizationFixture();
  const second = await openSharedSessionTabs(f);
  const firstPending = f.declare();
  const secondPending = f.declare("known_containers", [CONTAINER], second);
  await started.promise;
  authorization.resolve([CONTAINER]);
  await Promise.all([firstPending, secondPending]);
  expect(f.closed).toEqual([]);
  expect(calls()).toBe(1);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(2);
  f.gateway.stop();
});

test("tabs with different declarations wait without closing the shared session", async () => {
  const calls: string[][] = [];
  const { authorization, f, started } = createGatedAuthorizationFixture({
    onCall: (_user, ids) => {
      calls.push(ids);
    },
    onSubsequentCall: async (_user, ids) => ids,
  });
  const second = await openSharedSessionTabs(f);
  const firstPending = f.declare();
  await started.promise;
  const secondPending = f.declare("known_containers", [OTHER], second);
  authorization.resolve([CONTAINER]);
  await Promise.all([firstPending, secondPending]);
  expect(f.closed).toEqual([]);
  expect(calls).toEqual([[CONTAINER], [OTHER]]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  expect(f.router.interestedSocketCount(OTHER)).toBe(1);
  f.gateway.stop();
});

test("an observed grant retries a denied query before acknowledging", async () => {
  const { calls, f } = await runGatedAccessChange({
    accessChangedId: CONTAINER,
    firstResolution: [],
    onSubsequentCall: async (_user, ids) => ids,
  });
  expect(calls).toBe(2);
  expect(f.closed).toEqual([]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  f.gateway.stop();
});

test("shared query invalidation lets both tabs retry with one fresh query", async () => {
  const { authorization, calls, f, started } = createGatedAuthorizationFixture({
    onSubsequentCall: async (_user, ids) => ids,
  });
  const second = await openSharedSessionTabs(f);
  const firstPending = f.declare();
  const secondPending = f.declare("known_containers", [CONTAINER], second);
  await started.promise;
  f.publish({ type: "access_changed", containerId: CONTAINER });
  authorization.resolve([CONTAINER]);
  await Promise.all([firstPending, secondPending]);
  expect(calls()).toBe(2);
  expect(f.closed).toEqual([]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(2);
  f.gateway.stop();
});

test("the router indexes only IDs carried by verified proofs", async () => {
  const f = fixture({ authorize: async () => [] });
  f.gateway.websocket.open(f.socket);
  f.router.applyAuthorizedContainerInterest(
    f.socket,
    { kind: "add", containerIds: [CONTAINER] },
    [],
  );
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  f.publish({ type: "access_changed", containerId: CONTAINER });
  expect(f.sent).toEqual([]);
  f.gateway.stop();
});

test("unrelated changes do not retry a denied declaration", async () => {
  let calls = 0;
  const f = fixture({
    authorize: async () => {
      calls++;
      f.publish({ type: "access_changed", containerId: OTHER });
      return [];
    },
  });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  expect(calls).toBe(1);
  expect(f.closed).toEqual([]);
  expect(f.sent.at(-1)).toEqual({
    type: "known_containers_ack",
    declarationId: "declaration",
    containerIds: [],
  });
  f.gateway.stop();
});

test("a fresh denied re-add evicts an earlier subscription after a missed hint", async () => {
  let readable = true;
  const f = fixture({ authorize: async (_user, ids) => (readable ? ids : []) });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  readable = false;
  await f.declare();
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.sent.at(-1)).toMatchObject({ containerIds: [] });
  f.gateway.stop();
});
