import { expect, test } from "bun:test";
import { runSeed } from "../harness/chaosRun";
import { recordedRun } from "../harness/chaosWorld";
import { envInt } from "../harness/envInt";

const DEFAULT_SMOKE_SEEDS = [1337, 2026] as const;
const DEFAULT_SMOKE_STEPS = 12;

const envSeed = envInt("CHAOS_SEED", null);
const seeds = envSeed === null ? DEFAULT_SMOKE_SEEDS : [envSeed];
const steps = Math.max(1, envInt("CHAOS_STEPS", DEFAULT_SMOKE_STEPS));

// Deterministic seeded chaos fuzzer: interleaves random access-control
// mutations (shares, revokes, groups, multi-links, restarts, edits) with
// recoverable server faults (KV wipe, cursor HMAC rotation, realtime hub drop,
// update tampering + repair, and DB snapshot/restore lost-edit recovery), then
// compares every device against `AccessModel`. Set `CHAOS_SEED` and
// `CHAOS_STEPS` to replay or widen any sequence.
for (const seed of seeds) {
  test(`seeded chaos run converges with the access model (seed=${seed}, steps=${steps})`, async () => {
    const applied = await recordedRun(
      `seed-${seed}-steps-${steps}`,
      (world, cleanups) => runSeed(world, cleanups, { seed, steps }),
    );
    expect(applied.filter(({ kind }) => kind !== "verify")).toHaveLength(steps);
  }, 240_000);
}
