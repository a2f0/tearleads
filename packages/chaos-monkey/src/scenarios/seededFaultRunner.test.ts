import { afterEach, expect, test } from "bun:test";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { runSeededChaosSequence } from "../harness/seededFaults";

// In seed 1 a refused edit is sent once its writer's access is back, and in seed
// 4 a live device meets a damaged update. Both are right, and both failed once.
const DEFAULT_SMOKE_SEEDS = [1337, 2026, 1, 4] as const;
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
    world = await World.create({ persistent: true });
    const result = await runSeededChaosSequence(world, seed, steps, cleanups);
    expect(result.transcript.length).toBeGreaterThanOrEqual(steps);
  }, 240_000);
}
