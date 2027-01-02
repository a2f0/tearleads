import { World } from "@tearleads/bob-and-alice/harness/world";
import { ChaosRunError } from "./chaosRun";
import { explainFailure } from "./replayFile";

type Cleanup = () => void | Promise<void>;

/**
 * Gives `use` a world of its own, whose devices keep their databases over a
 * restart, and undoes what the run did to the server when it ends.
 */
export async function withChaosWorld<Result>(
  use: (world: World, cleanups: Cleanup[]) => Promise<Result>,
): Promise<Result> {
  const cleanups: Cleanup[] = [];
  const world = await World.create({
    agreesToMoves: true,
    persistent: true,
  });
  try {
    return await use(world, cleanups);
  } finally {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      world.dispose();
    }
  }
}

/** The same, and a run that fails leaves its record under `name`. */
export async function recordedRun<Result>(
  name: string,
  use: (world: World, cleanups: Cleanup[]) => Promise<Result>,
): Promise<Result> {
  try {
    return await withChaosWorld(use);
  } catch (error) {
    throw error instanceof ChaosRunError
      ? await explainFailure(name, error)
      : error;
  }
}
