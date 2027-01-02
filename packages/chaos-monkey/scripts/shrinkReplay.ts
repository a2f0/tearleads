import { test } from "bun:test";
import { basename } from "node:path";
import type { ChaosOperation } from "../src/harness/chaosOperations";
import {
  type ChaosFailureRecord,
  ChaosRunError,
  replay,
} from "../src/harness/chaosRun";
import { withChaosWorld } from "../src/harness/chaosWorld";
import { envInt } from "../src/harness/envInt";
import { readReplay, saveFailure } from "../src/harness/replayFile";
import { failureKind, headline, shrink } from "../src/harness/shrink";

const { CHAOS_REPLAY } = process.env;
const attempts = Math.max(1, envInt("CHAOS_ATTEMPTS", 3));
const minutes = Math.max(1, envInt("CHAOS_MINUTES", 10));

/**
 * Runs `operations` up to `attempts` times, because a replay repeats the choices
 * of a run and not its timing. Returns the first run that fails as `wanted`.
 */
async function firstFailure(
  operations: readonly ChaosOperation[],
  wanted: string,
): Promise<ChaosFailureRecord | null> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await withChaosWorld((world, cleanups) =>
        replay(world, cleanups, operations),
      );
    } catch (error) {
      if (!(error instanceof ChaosRunError)) throw error;
      const kind = failureKind(error.record.failure);
      if (kind === wanted) return error.record;
      console.log(`Failed in another way: ${kind}`);
    }
  }
  return null;
}

// Not part of the suite: `bun run shrink` names this file. It needs bun:test only
// because the harness it drives does.
test(
  "shrinks a failing chaos run",
  async () => {
    if (!CHAOS_REPLAY) throw new Error("CHAOS_REPLAY names the run to shrink");
    const name = `${basename(CHAOS_REPLAY, ".json")}-small`;
    // A record lists what ran and meant something, and so never a skipped step.
    const save = ({ failure, operations }: ChaosFailureRecord) =>
      saveFailure(name, { failure: headline(failure), operations });
    const saved = await readReplay(CHAOS_REPLAY);
    const wanted = failureKind(saved.failure);
    console.log(`Looking for: ${wanted}`);
    const first = await firstFailure(saved.operations, wanted);
    if (!first) {
      throw new Error(`The run did not fail like that in ${attempts} attempts`);
    }
    let path = await save(first);
    let smallest = first;
    const deadline = performance.now() + minutes * 60_000;
    await shrink(first.operations, async (candidate) => {
      if (performance.now() > deadline) return false;
      const found = await firstFailure(candidate, wanted);
      if (!found) return false;
      // One that failed sooner may have left a shorter record already.
      if (found.operations.length < smallest.operations.length) {
        smallest = found;
        path = await save(found);
        console.log(`Still fails with ${found.operations.length} operations`);
      }
      return true;
    });
    console.log(
      `${saved.operations.length} -> ${smallest.operations.length} operations: ${path}`,
    );
  },
  (minutes + 10) * 60_000,
);
