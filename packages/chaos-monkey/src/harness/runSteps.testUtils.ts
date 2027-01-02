import { expect } from "bun:test";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import { type ChaosState, createChaosState } from "./chaosState";
import { withChaosWorld } from "./chaosWorld";

type Apply = (...operations: readonly ChaosOperation[]) => Promise<void>;

/**
 * Starts a run, applies `first`, and gives `use` what applies more operations.
 * Each of them has to mean something at its turn.
 */
export function inRun(
  first: readonly ChaosOperation[],
  use: (state: ChaosState, apply: Apply) => Promise<void>,
): Promise<void> {
  return withChaosWorld(async (world, cleanups) => {
    const state = await createChaosState(world, cleanups);
    const apply: Apply = async (...operations) => {
      for (const operation of operations) {
        const applied = await applyOperation(state, operation);
        expect({ applied, operation }).toEqual({ applied: true, operation });
      }
    };
    await apply(...first);
    await use(state, apply);
  });
}
