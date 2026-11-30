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
  /**
   * User notes seeded into each created folder (0 = CLI folder-only pull;
   * >0 = full device-first folder + document pull).
   */
  readonly documentsPerFolder: number;
  /** Capture per-route API ORM statements, transactions, and pure read repeats. */
  readonly statements: boolean;
}

/** Registration provisions four folders; a tree needs some of its own. */
const MIN_FOLDERS = 10;
const MAX_LATENCY_MS = 5_000;
const MAX_DOCUMENTS_PER_FOLDER = 50;

export const hydrationUsage = `Measure a new device's first pull of an account's folder tree.

DATABASE_URL=postgres://$USER@localhost:5432/<scratch> \\
  bun run perf:hydration [--folders 50,200] [--fanout 10] [--samples 3] \\
    [--latency-ms 0] [--documents-per-folder 0] [--statements]

Boots the API in this process against a local scratch database and registers
one account through the SDK. For each --folders size, the account's tree
grows to that many folders in all, --fanout children to a folder, created as
the app creates them. With --documents-per-folder 0 (default), a new device
pulls the folder tree as the command line does (memberships, folder listing,
and folder metadata until sync is idle). With --documents-per-folder > 0, each
created folder also holds that many notes and the new device opens device-first
reconciliation until all folders and notes have downloaded. Pass --statements
to capture per-route ORM statement attribution (off by default so timed
wall-clock runs carry no observer overhead). With --latency-ms, every request
of a pull waits that long before it reaches the API. Reports are saved under
.test_files/performance/.`;

interface MutableHydrationOptions {
  folders: number[];
  fanout: number;
  samples: number;
  latencyMs: number;
  documentsPerFolder: number;
  statements: boolean;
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
    case "--documents-per-folder":
      options.documentsPerFolder = nonNegativeInteger(
        value,
        flag,
        MAX_DOCUMENTS_PER_FOLDER,
      );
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
    documentsPerFolder: 0,
    statements: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--help" || flag === "-h") return null;
    if (!flag) continue;
    if (flag === "--statements") {
      options.statements = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    index += 1;
    applyHydrationOption(options, flag, value);
  }
  return options;
}
