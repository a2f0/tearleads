import {
  ascendingIntegers,
  integer,
  nonNegativeInteger,
} from "../inProcess/optionValues";

/**
 * `catch-up` is the reconciler's `catchUpNow`, what Explorer's Refresh runs;
 * `rebuild` is `reconcileNow`, the full repair Explorer's Sync Lanes offers.
 */
export const refreshModes = ["catch-up", "rebuild"] as const;

export type RefreshMode = (typeof refreshModes)[number];

export interface RefreshOptions {
  /** Note counts the account grows to, ascending. */
  readonly documents: readonly number[];
  /** Notes per folder; folders are created under the root as needed. */
  readonly perFolder: number;
  /** Quiet refreshes measured per mode at each size. */
  readonly samples: number;
  /** How long no request may start or finish before a refresh counts as settled. */
  readonly quietMs: number;
  /** Notes another device adds, with no hint, before each mode's recovery refresh. */
  readonly peerEdits: number;
  /** The refreshes to measure, in order. */
  readonly modes: readonly RefreshMode[];
}

const MAX_DOCUMENTS = 5_000;

export const refreshUsage = `Count the requests Explorer's Refresh and Rebuild make.

DATABASE_URL=postgres://$USER@localhost:5432/<scratch> \\
  bun run perf:refresh [--documents 10,100,1000] [--per-folder 10] \\
    [--samples 2] [--quiet-ms 1000] [--peer-edits 3] \\
    [--modes catch-up,rebuild]

Boots the API in this process against a local scratch database and registers
one account through the SDK. For each --documents size, the account grows to
that many notes, --per-folder to a folder under its root, created as the app
creates them, and reloads once as a page load does. Then, on the running SDK,
each mode is measured --samples times with nothing changed. With
--peer-edits, a second device of the same identity then adds that many notes
before each mode's recovery refresh. No socket is open, so the peer's hints
are lost, as a hint lost on a healthy connection is; the report says whether
the refresh showed the peer's notes. Reports are saved under
.test_files/performance/.`;

interface MutableRefreshOptions {
  documents: number[];
  perFolder: number;
  samples: number;
  quietMs: number;
  peerEdits: number;
  modes: RefreshMode[];
}

function isRefreshMode(value: string): value is RefreshMode {
  return refreshModes.some((mode) => mode === value);
}

function parseModes(value: string): RefreshMode[] {
  const modes = value.split(",").map((item) => item.trim());
  const valid = modes.filter(isRefreshMode);
  if (valid.length !== modes.length || new Set(valid).size !== valid.length)
    throw new Error(
      `--modes must list distinct modes from ${refreshModes.join(", ")}.`,
    );
  return valid;
}

function applyRefreshOption(
  options: MutableRefreshOptions,
  flag: string,
  value: string,
): void {
  switch (flag) {
    case "--documents":
      options.documents = ascendingIntegers(value, flag, 1, MAX_DOCUMENTS);
      return;
    case "--per-folder":
      options.perFolder = integer(value, flag, 1, MAX_DOCUMENTS);
      return;
    case "--samples":
      options.samples = integer(value, flag, 1, 10);
      return;
    case "--quiet-ms":
      options.quietMs = integer(value, flag, 100, 10_000);
      return;
    case "--peer-edits":
      options.peerEdits = nonNegativeInteger(value, flag, 500);
      return;
    case "--modes":
      options.modes = parseModes(value);
      return;
    default:
      throw new Error(`Unknown option ${flag}.`);
  }
}

export function parseRefreshOptions(
  args: readonly string[],
): RefreshOptions | null {
  const options: MutableRefreshOptions = {
    documents: [10, 100, 1000],
    perFolder: 10,
    samples: 2,
    quietMs: 1000,
    peerEdits: 3,
    modes: [...refreshModes],
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--help" || flag === "-h") return null;
    if (!flag) continue;
    const value = args[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    index += 1;
    applyRefreshOption(options, flag, value);
  }
  return options;
}
