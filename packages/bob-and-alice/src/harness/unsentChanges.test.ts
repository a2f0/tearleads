import { afterEach, expect, test } from "bun:test";
import { preparingAnswer } from "./preparingServer";
import { until } from "./until";
import { World } from "./world";
import {
  createFoldersBatch,
  primary,
  requireWriteReachedApi,
} from "./worldHelpers";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function twoFolders() {
  const created = await World.create();
  world = created;
  const alice = await created.register("alice");
  const root = created.root(alice);
  const from = await created.createFolder(alice, root, "From");
  const to = await created.createFolder(alice, root, "To");
  return { alice, created, from, root, to };
}

// The model takes a change for made once the device is idle, and a device that
// still has it queued is idle too.
test("a change that is still queued is not taken for made", async () => {
  const { alice, created, from, root, to } = await twoFolders();
  const [first, second] = [
    await created.createDocument(alice, from, "first"),
    await created.createDocument(alice, from, "second"),
  ];
  await created.linkDocument(alice, second, to);

  primary(alice).setOnline(false);
  const changes = [
    ["create", () => created.createFolder(alice, root, "New")],
    ["create", () => createFoldersBatch(created, alice, root, ["A", "B"])],
    ["link", () => created.linkDocument(alice, first, to)],
    ["unlink", () => created.unlinkDocument(alice, second, to)],
    ["move", () => created.moveFolder(alice, from, to)],
  ] as const;
  for (const [write, change] of changes) {
    await expect(change()).rejects.toThrow(`${write} did not reach the API`);
  }
}, 120_000);

test("a device waits for its queued work only while it has a network", async () => {
  const device = primary((await twoFolders()).alice);
  const isRefreshing = async () => {
    const reply = await device.engine.dispatch({ method: "syncStatus" });
    return (
      reply.kind === "syncStatus" && reply.status.rootRefreshInProgress === true
    );
  };
  const tree = await device.tree();
  device.setOnline(false);
  const refreshed = tree.refresh().catch(() => false);
  await until(isRefreshing, "the refresh to be queued");
  await device.idle(5_000);
  expect(await isRefreshing()).toBe(true);

  device.setOnline(true);
  await device.idle();
  expect(await isRefreshing()).toBe(false);
  await refreshed;
}, 60_000);

const unavailable = () =>
  Response.json({ error: "unavailable" }, { status: 503 });
const usual = () => null;

// The device goes on by itself after a 202, so the change is on its way. It is
// not if the server never gets further, or answers something else after all.
for (const { answers, arrives, atLeast, server } of [
  {
    answers: [preparingAnswer, preparingAnswer, usual],
    arrives: true,
    atLeast: 3,
    server: "is ready soon",
  },
  {
    answers: [...Array.from({ length: 5 }, () => preparingAnswer), usual],
    arrives: true,
    atLeast: 6,
    server: "is ready once the device shows that as a failure",
  },
  {
    answers: [preparingAnswer],
    arrives: false,
    atLeast: 3,
    server: "never gets ready",
  },
  {
    answers: [preparingAnswer, unavailable],
    arrives: false,
    atLeast: 2,
    server: "fails then",
  },
]) {
  test(`a change waits for a server that prepares and ${server}`, async () => {
    const { alice, created, from, to } = await twoFolders();
    let answered = 0;
    primary(alice).transport.overrideResponses(
      ({ method, path }) =>
        method === "POST" && path.startsWith("/containers/"),
      () => {
        const answer = answers[Math.min(answered, answers.length - 1)];
        answered += 1;
        return answer?.() ?? null;
      },
    );

    const device = primary(alice);
    await (await device.tree()).moveContainer(from.id, to.id);
    await device.idle();
    const moved = requireWriteReachedApi(
      created,
      device,
      from.id,
      "move",
      12_000,
    );
    if (arrives) await moved;
    else await expect(moved).rejects.toThrow("move did not reach the API");
    expect(answered).toBeGreaterThanOrEqual(atLeast);
  }, 60_000);
}
