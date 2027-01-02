import { test } from "bun:test";
import { basename } from "node:path";
import type { ChaosOperation } from "../src/harness/chaosOperations";
import { ChaosRunError, replay } from "../src/harness/chaosRun";
import { withChaosWorld } from "../src/harness/chaosWorld";
import { readReplay, saveFailure } from "../src/harness/replayFile";
import { failureKind, headline, shrink } from "../src/harness/shrink";

const {
  CHAOS_ATTEMPTS = "3",
  CHAOS_MINUTES = "10",
  CHAOS_REPLAY,
} = process.env;
const attempts = Math.max(1, Number.parseInt(CHAOS_ATTEMPTS, 10));
const minutes = Math.max(1, Number.parseInt(CHAOS_MINUTES, 10));

/**
 * Runs `operations` up to `attempts` times, because a replay repeats the choices
 * of a run and not its timing. Returns the first failure, or null.
 */
async function firstFailure(
  operations: readonly ChaosOperation[],
  isWanted: (failure: string) => boolean,
): Promise<string | null> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await withChaosWorld((world, cleanups) =>
        replay(world, cleanups, operations),
      );
    } catch (error) {
      if (!(error instanceof ChaosRunError)) throw error;
      const { failure } = error.record;
      if (isWanted(failure)) return failure;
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
    const saved = await readReplay(CHAOS_REPLAY);
    const wanted = failureKind(saved.failure);
    console.log(`Looking for: ${wanted}`);
    const isWanted = (failure: string) => failureKind(failure) === wanted;
    let failure = await firstFailure(saved.operations, isWanted);
    if (failure === null) {
      throw new Error(`The run passed ${attempts} times; nothing to shrink`);
    }
    const name = `${basename(CHAOS_REPLAY, ".json")}-small`;
    const deadline = performance.now() + minutes * 60_000;
    const operations = await shrink(saved.operations, async (candidate) => {
      if (performance.now() > deadline) return false;
      const found = await firstFailure(candidate, isWanted);
      if (found === null) return false;
      failure = found;
      await saveFailure(name, {
        failure: headline(failure),
        operations: candidate,
      });
      console.log(`Still fails with ${candidate.length} operations`);
      return true;
    });
    const path = await saveFailure(name, {
      failure: headline(failure),
      operations,
    });
    console.log(
      `${saved.operations.length} -> ${operations.length} operations: ${path}`,
    );
  },
  (minutes + 10) * 60_000,
);
