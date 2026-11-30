import {
  ascendingIntegers,
  integer,
  MAX_TREE_SIZE,
  nonNegativeInteger,
} from "../inProcess/optionValues";

export interface HydrationOptions {
  /**
   * Tree sizes the account grows to, ascending. A size counts every folder a
   * new device pulls: the root, the system folders and the created ones.
   */
  readonly folders: readonly number[];
  /** Children per folder in the breadth-first tree. */
  readonly fanout: number;
  /** Cold pulls measured at each size, each on a new device. */
  readonly samples: number;
  /** How long every measured request waits before it reaches the API. */
  readonly latencyMs: number;
}

/** Registration provisions four folders; a tree needs some of its own. */
const MIN_FOLDERS = 10;
const MAX_LATENCY_MS = 5_000;

export const hydrationUsage = `Measure a new device's first pull of an account's folder tree.

DATABASE_URL=postgres://$USER@localhost:5432/<scratch> \\
  bun run perf:hydration [--folders 50,200] [--fanout 10] [--samples 3] \\
    [--latency-ms 0]

Boots the API in this process against a local scratch database and registers
one account through the SDK. For each --folders size, the account's tree
grows to that many folders in all, --fanout children to a folder, created as
the app creates them. Then, --samples times, a new device signs in with the
account's keys over an empty local database and pulls the tree as the command
line does: it reads the memberships, lists the folders, and waits until every
folder's metadata has synced. With --latency-ms, every request of a pull
waits that long before it reaches the API, so requests sent one after another
cost wall time as they do against a deployment. Reports are saved under
.test_files/performance/.`;

interface MutableHydrationOptions {
  folders: number[];
  fanout: number;
  samples: number;
  latencyMs: number;
}

function applyHydrationOption(
  options: MutableHydrationOptions,
  flag: string,
  value: string,
): void {
  switch (flag) {
    case "--folders":
      options.folders = ascendingIntegers(
        value,
        flag,
        MIN_FOLDERS,
        MAX_TREE_SIZE,
      );
      return;
    case "--fanout":
      options.fanout = integer(value, flag, 1, 1_000);
      return;
    case "--samples":
      options.samples = integer(value, flag, 1, 10);
      return;
    case "--latency-ms":
      options.latencyMs = nonNegativeInteger(value, flag, MAX_LATENCY_MS);
      return;
    default:
      throw new Error(`Unknown option ${flag}.`);
  }
}

export function parseHydrationOptions(
  args: readonly string[],
): HydrationOptions | null {
  const options: MutableHydrationOptions = {
    folders: [50, 200],
    fanout: 10,
    samples: 3,
    latencyMs: 0,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--help" || flag === "-h") return null;
    if (!flag) continue;
    const value = args[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    index += 1;
    applyHydrationOption(options, flag, value);
  }
  return options;
}
