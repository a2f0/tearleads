import type { World } from "@tearleads/bob-and-alice/harness/world";
import { installsOf } from "@tearleads/bob-and-alice/harness/worldHelpers";
import { applyOperation } from "./applyOperation";
import { type ChaosOperation, describeOperation } from "./chaosOperations";
import { type ChaosState, createChaosState } from "./chaosState";
import { createSeededChooser } from "./seededChoices";

/** How many steps a seeded run takes between two looks at every device. */
const STEPS_PER_VERIFY = 6;

/** What a failed run did, without an id that means nothing in the next run. */
export interface ChaosFailureRecord {
  readonly failure: string;
  /** Every operation up to the one that failed. */
  readonly operations: readonly ChaosOperation[];
  /** Every request of every device, in the order the server saw them. */
  readonly requests: readonly string[];
}

export class ChaosRunError extends Error {
  constructor(
    readonly record: ChaosFailureRecord,
    cause: unknown,
  ) {
    const steps = record.operations.map(
      (operation, index) => `${index + 1}. ${describeOperation(operation)}`,
    );
    super(`${record.failure}\nOperations:\n${steps.join("\n")}`, { cause });
    this.name = "ChaosRunError";
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Writes each id as the name the run has for it, or else by its first use. */
function createIdNames(state: ChaosState): (text: string) => string {
  const names = new Map<string, string>();
  for (const { name, userId } of state.users) names.set(userId, name);
  for (const [name, id] of state.rootIds) names.set(id, `${name}-root`);
  const { documents, folders } = state.purged;
  for (const [name, { id }] of [...state.folders, ...folders]) {
    names.set(id, name);
  }
  for (const [name, { group }] of state.groups) names.set(group.id, name);
  for (const [name, { documentId }] of [...state.documents, ...documents]) {
    names.set(documentId, name);
  }
  let unknown = 0;
  return (text) =>
    text.replace(UUID, (id) => {
      const known = names.get(id);
      if (known) return known;
      unknown += 1;
      const name = `id-${unknown}`;
      names.set(id, name);
      return name;
    });
}

/** What went wrong, on every device where something did. */
function explain(error: unknown): string {
  if (error instanceof AggregateError) {
    return error.errors.map(explain).sort().join("\n");
  }
  return Bun.stripANSI(error instanceof Error ? error.message : String(error));
}

function recordFailure(
  state: ChaosState,
  start: number,
  operations: readonly ChaosOperation[],
  error: unknown,
): ChaosFailureRecord {
  const nameIds = createIdNames(state);
  const requests = state.users
    .flatMap(installsOf)
    .flatMap(({ transport }) => transport.requestsSince(start))
    .sort((one, other) => one.at - other.at)
    .map(({ line }) => nameIds(line.trim()));
  return {
    failure: nameIds(explain(error)),
    operations: [...operations],
    requests,
  };
}

/**
 * Sets up a run in `world` and applies what `next` gives until it gives nothing
 * more. Returns the operations that meant something, in order.
 */
async function run(
  world: World,
  cleanups: Array<() => void | Promise<void>>,
  plan: (
    state: ChaosState,
  ) => () => ChaosOperation | null | Promise<ChaosOperation>,
): Promise<readonly ChaosOperation[]> {
  const start = performance.now();
  const state = await createChaosState(world, cleanups);
  const next = plan(state);
  const applied: ChaosOperation[] = [];
  try {
    for (let operation = await next(); operation; operation = await next()) {
      applied.push(operation);
      if (!(await applyOperation(state, operation))) applied.pop();
    }
  } catch (error) {
    throw new ChaosRunError(recordFailure(state, start, applied, error), error);
  }
  return applied;
}

/**
 * Applies `steps` operations that `seed` chooses, and compares every note on
 * every device with the access model after every sixth and the last.
 */
export function runSeed(
  world: World,
  cleanups: Array<() => void | Promise<void>>,
  { seed, steps }: { readonly seed: number; readonly steps: number },
): Promise<readonly ChaosOperation[]> {
  return run(world, cleanups, (state) => {
    const choose = createSeededChooser(state, seed);
    let step = 0;
    let verified = true;
    return () => {
      if (!verified && (step % STEPS_PER_VERIFY === 0 || step === steps)) {
        verified = true;
        return { kind: "verify" };
      }
      if (step === steps) return null;
      step += 1;
      verified = false;
      return choose(step, steps - step);
    };
  });
}

/**
 * Applies `operations` again, and always ends with a look at every device. One
 * that means nothing any more, because an operation before it was left out, is
 * skipped.
 */
export function replay(
  world: World,
  cleanups: Array<() => void | Promise<void>>,
  operations: readonly ChaosOperation[],
): Promise<readonly ChaosOperation[]> {
  const endsVerified = operations.at(-1)?.kind === "verify";
  const all: readonly ChaosOperation[] = endsVerified
    ? operations
    : [...operations, { kind: "verify" }];
  return run(world, cleanups, () => {
    const rest = all.values();
    return () => rest.next().value ?? null;
  });
}
