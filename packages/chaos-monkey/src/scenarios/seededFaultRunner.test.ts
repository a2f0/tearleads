import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { runSeededChaosSequence } from "../harness/seededFaults";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";

const DEFAULT_SMOKE_SEEDS = [1337, 2026] as const;
const DEFAULT_SMOKE_STEPS = 12;

function parseEnvInt(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer (got ${raw})`);
  }
  return parsed;
}

function configuredSeeds(): readonly number[] {
  const envSeed = parseEnvInt("CHAOS_SEED");
  return envSeed !== null ? [envSeed] : DEFAULT_SMOKE_SEEDS;
}

function configuredSteps(): number {
  const envSteps = parseEnvInt("CHAOS_STEPS");
  return envSteps !== null ? Math.max(1, envSteps) : DEFAULT_SMOKE_STEPS;
}

let world: World | null = null;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  world?.dispose();
  world = null;
});

// Deterministic seeded chaos fuzzer: interleaves random access-control
// mutations (shares, revokes, groups, multi-links, restarts, edits) with
// recoverable server faults (KV wipe, cursor HMAC rotation, realtime hub drop,
// update tampering + repair, and DB snapshot/restore lost-edit recovery), then
// compares every device against `AccessModel`. Set `CHAOS_SEED` and
// `CHAOS_STEPS` to replay or widen any sequence.
for (const seed of configuredSeeds()) {
  const steps = configuredSteps();
  test(`seeded chaos run converges with the access model (seed=${seed}, steps=${steps})`, async () => {
    world = await World.create();
    const result = await runSeededChaosSequence(world, seed, steps, cleanups);
    expect(result.transcript.length).toBeGreaterThanOrEqual(steps);
  }, 240_000);
}

// Gap (#3625) discovered by seeded chaos run (seed=2026): after revoking a user
// rotates a folder's KEK, an unedited document in that folder reports
// `contentKeyBundleStale: true`. Linking (or moving) it before an edit heals
// the bundle fails inside `linkSet` and records a false `invalid_shape
// document.link` security incident against an honest API.
if (parseEnvInt("CHAOS_SEED") === null) {
  test("gap (#3625): linking a document in a revoke-rotated folder records a false invalid_shape incident", async () => {
    world = await World.create();
    const { alice, bob, folder, document, aliceDevice } =
      await sharedFolder(world);
    const aux = await world.createFolder(alice, world.root(alice), "Aux");
    const carol = await world.register("carol");
    await world.addToOrganization(alice, carol);
    await world.shareWithUser(alice, aux, carol);

    await world.revoke(alice, folder, bob);
    await world.linkDocument(alice, document, aux);

    expect(incidentCodes(aliceDevice)).toContain("invalid_shape document.link");
    const carolDevice = carol.devices[0];
    if (!carolDevice) throw new Error("Expected Carol's device");
    // Because the link failed on the stale content-key bundle, Carol cannot
    // discover the document in `Aux` even though Alice linked it.
    expect(await readText(carolDevice, world.documentRef(document))).toBeNull();
  }, 120_000);
}
