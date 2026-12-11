import {
  type HttpWireTraffic,
  httpTrafficSince,
} from "../inProcess/httpCounterProxy";
import { type PostgresTraffic, trafficSince } from "../inProcess/postgresWire";
import type { LocalSqlAttribution } from "../localDatabase";
import type { ReloadAccount } from "../reload/reloadAccount";
import type { RefreshMode } from "./options";
import type { RefreshOutcome, RefreshTarget } from "./runRefresh";

export interface RefreshMeasurement extends RefreshOutcome {
  readonly documents: number;
  readonly folders: number;
  readonly mode: RefreshMode;
  /** Nothing changed, or another device added notes whose hints were lost. */
  readonly state: "quiet" | "peer-edited";
  readonly sample: number;
  /**
   * Whether the peer folder showed, afterwards, every note it showed before
   * and, after peer edits, each note the peer added.
   */
  readonly recovered: boolean;
  /** The refresh's requests on the wire, with body bytes per route. */
  readonly http: HttpWireTraffic;
  readonly database: PostgresTraffic;
  /** Statements the client ran against its local SQLite database. */
  readonly localSql: {
    readonly calls: number;
    readonly durationMs: number;
    readonly attribution?: LocalSqlAttribution;
  };
}

type RefreshAccount = Pick<
  ReloadAccount,
  "grow" | "reload" | "folders" | "localSql"
> &
  RefreshTarget &
  Partial<Pick<ReloadAccount, "captureSqlWindow" | "peerEdit">>;

/**
 * Grows the account to each size and reloads it once, as a page load does.
 * Then, per mode, measures `samples` refreshes with nothing changed and,
 * when `peerEdits` is positive, one recovery refresh after another device
 * adds that many notes with no hint delivered.
 */
export async function measureRefreshes(input: {
  readonly account: RefreshAccount;
  readonly options: {
    readonly documents: readonly number[];
    readonly perFolder: number;
    readonly samples: number;
    readonly peerEdits: number;
    readonly modes: readonly RefreshMode[];
  };
  readonly refresh: (
    target: RefreshTarget,
    mode: RefreshMode,
  ) => Promise<RefreshOutcome>;
  /** Shows the peer folder in the view and waits for quiet. */
  readonly showPeerFolder: (target: RefreshTarget) => Promise<void>;
  readonly traffic: () => PostgresTraffic;
  readonly http: () => HttpWireTraffic;
  readonly grown?:
    | ((documents: number, durationMs: number) => void)
    | undefined;
  readonly measured: (measurement: RefreshMeasurement) => Promise<void>;
}): Promise<void> {
  const { account, options } = input;
  let documents = 0;
  const runOne = async (
    mode: RefreshMode,
    state: RefreshMeasurement["state"],
    sample: number,
    added = 0,
  ) => {
    const traffic = input.traffic();
    const http = input.http();
    const localSql = account.localSql();
    const sqlWindow = account.captureSqlWindow?.();
    let outcome: RefreshOutcome;
    let attribution: LocalSqlAttribution | undefined;
    try {
      outcome = await input.refresh(account, mode);
    } finally {
      attribution = sqlWindow?.finish();
    }
    const localAfter = account.localSql();
    await input.measured({
      documents,
      folders: account.folders(),
      mode,
      state,
      sample,
      ...outcome,
      recovered: outcome.visibleAfter >= outcome.visibleBefore + added,
      http: httpTrafficSince(input.http(), http),
      database: trafficSince(input.traffic(), traffic),
      localSql: {
        calls: localAfter.calls - localSql.calls,
        durationMs: Math.round(localAfter.durationMs - localSql.durationMs),
        ...(attribution ? { attribution } : {}),
      },
    });
  };
  for (const size of options.documents) {
    const started = performance.now();
    await account.grow(size, options.perFolder);
    documents = Math.max(documents, size);
    input.grown?.(size, Math.round(performance.now() - started));
    // The app's steady state: a page load whose catch-up has settled, with
    // the folder the peer will write to on screen.
    await account.reload();
    await input.showPeerFolder(account);
    for (let sample = 1; sample <= options.samples; sample += 1)
      for (const mode of options.modes) await runOne(mode, "quiet", sample);
    if (options.peerEdits <= 0 || !account.peerEdit) continue;
    for (const mode of options.modes) {
      await account.peerEdit(options.peerEdits);
      documents += options.peerEdits;
      await runOne(mode, "peer-edited", 1, options.peerEdits);
    }
  }
}
