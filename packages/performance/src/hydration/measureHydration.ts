import type { InProcessApiStatementAttribution } from "../inProcess/apiStatements";
import {
  type HttpWireTraffic,
  httpTrafficSince,
} from "../inProcess/httpCounterProxy";
import { type PostgresTraffic, trafficSince } from "../inProcess/postgresWire";
import type { ColdPullOutcome } from "./coldPull";

export interface HydrationMeasurement extends ColdPullOutcome {
  readonly sample: number;
  /**
   * The pull's requests on the wire, with request and response body bytes
   * per route, from the counting HTTP proxy the new device reaches the API
   * through.
   */
  readonly http: HttpWireTraffic;
  readonly database: PostgresTraffic;
  /** Per-route ORM statements, transactions, and pure read repeats for the pull. */
  readonly apiSql?: InProcessApiStatementAttribution;
}

/**
 * Grows the account's tree to each size, then pulls it `samples` times, each
 * on a new device with an empty local database. `Keys` is whatever signs a
 * new device in to the account.
 */
export async function measureHydrations<Keys>(input: {
  readonly account: {
    grow(
      size: number,
      fanout: number,
      documentsPerFolder?: number,
    ): Promise<void>;
    documents?: () => number;
    keyPackage(): Promise<Keys>;
  };
  readonly options: {
    readonly folders: readonly number[];
    readonly fanout: number;
    readonly samples: number;
    readonly documentsPerFolder?: number;
  };
  readonly pull: (
    keyPackage: Keys,
    expectedFolders: number,
    expectedDocuments: number,
  ) => Promise<ColdPullOutcome>;
  readonly traffic: () => PostgresTraffic;
  readonly http: () => HttpWireTraffic;
  readonly apiStatements?:
    | (() => { finish(): InProcessApiStatementAttribution })
    | undefined;
  readonly grown?:
    | ((folders: number, documents: number, durationMs: number) => void)
    | undefined;
  readonly measured: (measurement: HydrationMeasurement) => Promise<void>;
}): Promise<void> {
  const { account, options } = input;
  const keyPackage = await account.keyPackage();
  const documentsPerFolder = options.documentsPerFolder ?? 0;
  for (const folders of options.folders) {
    const started = performance.now();
    await account.grow(folders, options.fanout, documentsPerFolder);
    const expectedDocuments = account.documents?.() ?? 0;
    input.grown?.(
      folders,
      expectedDocuments,
      Math.round(performance.now() - started),
    );
    for (let sample = 1; sample <= options.samples; sample += 1) {
      const traffic = input.traffic();
      const http = input.http();
      const apiCapture = input.apiStatements?.();
      let outcome: ColdPullOutcome;
      let apiSql: InProcessApiStatementAttribution | undefined;
      try {
        outcome = await input.pull(keyPackage, folders, expectedDocuments);
        apiSql = apiCapture?.finish();
      } finally {
        apiCapture?.finish();
      }
      await input.measured({
        ...outcome,
        sample,
        http: httpTrafficSince(input.http(), http),
        database: trafficSince(input.traffic(), traffic),
        ...(apiSql ? { apiSql } : {}),
      });
    }
  }
}
