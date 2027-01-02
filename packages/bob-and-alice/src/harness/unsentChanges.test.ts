import { afterEach, expect, test } from "bun:test";
import { preparingAnswer } from "./preparingServer";
import { World } from "./world";
import { createFoldersBatch, primary } from "./worldHelpers";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// The model takes a change for made once the device is idle, and a device that
// still has it queued is idle too.
test("a change that is still queued is not taken for made", async () => {
  const created = await World.create();
  world = created;
  const alice = await created.register("alice");
  const root = created.root(alice);
  const from = await created.createFolder(alice, root, "From");
  const to = await created.createFolder(alice, root, "To");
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

const unavailable = () =>
  Response.json({ error: "unavailable" }, { status: 503 });
const usual = () => null;

// The device goes on by itself after a 202, so the change is on its way. It is
// not if the server never gets further, or answers something else after all.
for (const { answers, arrives, server } of [
  {
    answers: [preparingAnswer, preparingAnswer, usual],
    arrives: true,
    server: "is ready soon",
  },
  { answers: [preparingAnswer], arrives: false, server: "never gets ready" },
  {
    answers: [preparingAnswer, unavailable],
    arrives: false,
    server: "fails then",
  },
]) {
  test(`a change waits for a server that prepares and ${server}`, async () => {
    const created = await World.create();
    world = created;
    const alice = await created.register("alice");
    const root = created.root(alice);
    const from = await created.createFolder(alice, root, "From");
    const to = await created.createFolder(alice, root, "To");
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

    const start = performance.now();
    const moved = created.moveFolder(alice, from, to);
    if (arrives) await moved;
    else await expect(moved).rejects.toThrow("move did not reach the API");
    expect(answered).toBeGreaterThanOrEqual(answers.length);
    // Long before the time that such a change has at most.
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 60_000);
}
