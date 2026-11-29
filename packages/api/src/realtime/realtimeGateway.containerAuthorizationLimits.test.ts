import { expect, spyOn, test } from "bun:test";
import { MAX_WS_INTEREST_CONTAINER_IDS } from "@tearleads/validators/realtime";
import {
  CONTAINER,
  fixture,
} from "../../test/helpers/realtimeContainerAuthorization";
import * as sentry from "../diagnostics/sentry";
import { MAX_PATH_CONTAINERS_PER_AUTHORIZATION } from "./containerInterestTypes";

test("completed declarations release capacity for later updates", async () => {
  const f = fixture({ authorize: async (_user, ids) => ids });
  f.gateway.websocket.open(f.socket);
  for (let i = 0; i < 40; i++) await f.declare();
  expect(f.closed).toEqual([]);
  expect(
    f.sent.filter(
      (frame) => Reflect.get(frame, "type") === "known_containers_ack",
    ),
  ).toHaveLength(40);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  f.gateway.stop();
});

for (const flood of ["declarations", "retained IDs"] as const) {
  test(`pending authorization bounds ${flood} and discards late work`, async () => {
    const pending = Promise.withResolvers<string[]>();
    let calls = 0;
    const f = fixture({
      authorize: () => {
        calls++;
        return pending.promise;
      },
    });
    const ids =
      flood === "declarations"
        ? [CONTAINER]
        : Array.from({ length: MAX_WS_INTEREST_CONTAINER_IDS }, () =>
            crypto.randomUUID(),
          );
    f.gateway.websocket.open(f.socket);
    const first = f.declare("known_containers", ids);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const queued = Array.from(
      { length: flood === "declarations" ? 100 : 3 },
      () => f.declare("known_containers.add", ids),
    );
    try {
      expect(f.closed).toEqual([1013]);
      expect(calls).toBe(1);
    } finally {
      pending.resolve(ids);
      await Promise.all([first, ...queued]);
      f.gateway.stop();
    }
    expect(calls).toBe(1);
    expect(f.router.interestedSocketCount(ids[0] ?? "")).toBe(0);
    expect(f.sent).toEqual([]);
  });
}

test("the largest declaration has a capped authorization deadline", async () => {
  const pending = Promise.withResolvers<string[]>();
  const capture = spyOn(sentry, "captureApiError").mockImplementation(
    () => undefined,
  );
  const f = fixture({ timeoutMs: 2, authorize: () => pending.promise });
  const ids = Array.from({ length: MAX_WS_INTEREST_CONTAINER_IDS }, () =>
    crypto.randomUUID(),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  f.gateway.websocket.open(f.socket);
  const declaration = f.declare("known_containers", ids);
  try {
    expect(
      await Promise.race([
        declaration.then(() => "processed"),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("still waiting"), 100);
        }),
      ]),
    ).toBe("processed");
    expect(f.closed).toEqual([1011]);
  } finally {
    clearTimeout(timer);
    pending.resolve(ids);
    await declaration;
    capture.mockRestore();
    f.gateway.stop();
  }
  expect(f.router.interestedSocketCount(ids[0] ?? "")).toBe(0);
});

test("installed roots per socket are capped at MAX_WS_INTEREST_CONTAINER_IDS across add frames", async () => {
  const authorizedBatches: string[][] = [];
  const f = fixture({
    authorize: async (_user, ids) => {
      authorizedBatches.push([...ids]);
      return ids;
    },
  });
  const roots = Array.from({ length: MAX_WS_INTEREST_CONTAINER_IDS }, () =>
    crypto.randomUUID(),
  );
  const extraA = crypto.randomUUID();
  const extraB = crypto.randomUUID();
  f.gateway.websocket.open(f.socket);

  await f.declare("known_containers", roots);
  expect(f.router.interestOf(f.socket)).toHaveLength(
    MAX_WS_INTEREST_CONTAINER_IDS,
  );

  const firstRoot = roots[0];
  if (!firstRoot) throw new Error("Expected first root id");
  // Adding an already-held root alongside two excess roots refreshes only the
  // existing root and refuses the two excess roots without querying them.
  f.sent.length = 0;
  authorizedBatches.length = 0;
  await f.declare("known_containers.add", [firstRoot, extraA, extraB]);
  expect(authorizedBatches).toEqual([[firstRoot]]);
  expect(f.router.interestOf(f.socket)).toHaveLength(
    MAX_WS_INTEREST_CONTAINER_IDS,
  );
  expect(f.router.interestedSocketCount(extraA)).toBe(0);
  expect(f.router.interestedSocketCount(extraB)).toBe(0);
  expect(f.sent.at(-1)).toMatchObject({
    containerIds: [firstRoot],
    type: "known_containers_ack",
  });

  // Removing one root frees one slot; the next add admits only the first extra root.
  await f.declare("known_containers.remove", [firstRoot]);
  f.sent.length = 0;
  authorizedBatches.length = 0;
  await f.declare("known_containers.add", [extraA, extraB]);
  expect(authorizedBatches).toEqual([[extraA]]);
  expect(f.router.interestedSocketCount(extraA)).toBe(1);
  expect(f.router.interestedSocketCount(extraB)).toBe(0);
  expect(f.sent.at(-1)).toMatchObject({
    containerIds: [extraA],
    type: "known_containers_ack",
  });
  f.gateway.stop();
});

test("cumulative installed path containers stay within MAX_PATH_CONTAINERS_PER_AUTHORIZATION across add frames", async () => {
  const pathDepth = 16;
  const maxRootsAtDepth = Math.floor(
    MAX_PATH_CONTAINERS_PER_AUTHORIZATION / pathDepth,
  );
  const admittedRoots = Array.from({ length: maxRootsAtDepth }, () =>
    crypto.randomUUID(),
  );
  const overflowRoot = crypto.randomUUID();
  const paths: Record<string, string[]> = Object.fromEntries(
    [...admittedRoots, overflowRoot].map((containerId) => [
      containerId,
      [
        ...Array.from({ length: pathDepth - 1 }, () => crypto.randomUUID()),
        containerId,
      ],
    ]),
  );
  const f = fixture({
    authorize: async (_user, ids) => ids,
    paths,
  });
  f.gateway.websocket.open(f.socket);

  // Add in 4 batches of 16 roots (each with path length 16 => 64 * 16 = 1,024).
  const batchSize = maxRootsAtDepth / 4;
  for (let batch = 0; batch < 4; batch++) {
    await f.declare(
      "known_containers.add",
      admittedRoots.slice(batch * batchSize, (batch + 1) * batchSize),
    );
  }
  expect(f.router.interestOf(f.socket)).toHaveLength(maxRootsAtDepth);

  // Adding one more deep root would push total path containers past 1,024;
  // it must be refused and omitted from known_containers_ack, while refreshing
  // an already-held root still succeeds in EITHER declaration order.
  const firstRoot = admittedRoots[0];
  if (!firstRoot) throw new Error("Expected first root");
  for (const order of [
    [firstRoot, overflowRoot],
    [overflowRoot, firstRoot],
  ] as const) {
    f.sent.length = 0;
    await f.declare("known_containers.add", [...order]);
    expect(f.router.interestOf(f.socket)).toHaveLength(maxRootsAtDepth);
    expect(f.router.interestedSocketCount(firstRoot)).toBe(1);
    expect(f.router.interestedSocketCount(overflowRoot)).toBe(0);
    expect(f.sent.at(-1)).toMatchObject({
      containerIds: [firstRoot],
      type: "known_containers_ack",
    });
  }

  // Removing one deep root frees 16 path slots, admitting the overflow root.
  await f.declare("known_containers.remove", [firstRoot]);
  f.sent.length = 0;
  await f.declare("known_containers.add", [overflowRoot]);
  expect(f.router.interestedSocketCount(overflowRoot)).toBe(1);
  expect(f.sent.at(-1)).toMatchObject({
    containerIds: [overflowRoot],
    type: "known_containers_ack",
  });
  f.gateway.stop();
});

test("admitProofsWithinPathBudget rejects a deep root when spare slots are below its cost and keeps held roots first", async () => {
  const pathDepth = 16;
  const fullRootsCount =
    Math.floor(MAX_PATH_CONTAINERS_PER_AUTHORIZATION / pathDepth) - 1;
  const fullRoots = Array.from({ length: fullRootsCount }, () =>
    crypto.randomUUID(),
  );
  const shortHeldRoot = crypto.randomUUID();
  const newDeepRoot = crypto.randomUUID();
  const makePath = (rootId: string, length: number) => [
    ...Array.from({ length: length - 1 }, () => crypto.randomUUID()),
    rootId,
  ];
  const paths: Record<string, string[]> = {
    ...Object.fromEntries(fullRoots.map((id) => [id, makePath(id, pathDepth)])),
    // 63 * 16 + 15 = 1,023 used => 1 spare path slot so admitDeclarationIds
    // lets `newDeepRoot` through and `admitProofsWithinPathBudget` decides.
    [shortHeldRoot]: makePath(shortHeldRoot, pathDepth - 1),
    [newDeepRoot]: makePath(newDeepRoot, pathDepth),
  };
  const authorizedBatches: string[][] = [];
  const f = fixture({
    authorize: async (_user, ids) => {
      authorizedBatches.push(ids);
      return ids;
    },
    paths,
  });
  f.gateway.websocket.open(f.socket);

  const initialRoots = [...fullRoots, shortHeldRoot];
  for (let i = 0; i < initialRoots.length; i += 16) {
    await f.declare("known_containers.add", initialRoots.slice(i, i + 16));
  }
  expect(f.router.interestOf(f.socket)).toHaveLength(initialRoots.length);

  // Declare `[newDeepRoot, shortHeldRoot]` with 1 spare path slot: both pass
  // declaration pre-admission, but `admitProofsWithinPathBudget` must admit
  // `shortHeldRoot` first (1,023 total) and drop `newDeepRoot` (1,023+16>1,024).
  f.sent.length = 0;
  authorizedBatches.length = 0;
  await f.declare("known_containers.add", [newDeepRoot, shortHeldRoot]);
  expect(authorizedBatches).toEqual([[newDeepRoot, shortHeldRoot]]);
  expect(f.router.interestedSocketCount(shortHeldRoot)).toBe(1);
  expect(f.router.interestedSocketCount(newDeepRoot)).toBe(0);
  expect(f.sent.at(-1)).toMatchObject({
    containerIds: [shortHeldRoot],
    type: "known_containers_ack",
  });

  // If a previously-held root's refreshed path grows past the budget and must
  // be dropped, the socket receives `resync_required` for it.
  paths[shortHeldRoot] = makePath(shortHeldRoot, pathDepth + 1);
  f.sent.length = 0;
  await f.declare("known_containers.add", [shortHeldRoot]);
  expect(f.router.interestedSocketCount(shortHeldRoot)).toBe(0);
  expect(f.sent).toContainEqual({
    containerIds: [shortHeldRoot],
    type: "resync_required",
  });
  f.gateway.stop();
});
