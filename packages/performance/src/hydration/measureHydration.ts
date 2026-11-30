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
}

/**
 * Grows the account's tree to each size, then pulls it `samples` times, each
 * on a new device with an empty local database. `Keys` is whatever signs a
 * new device in to the account.
 */
export async function measureHydrations<Keys>(input: {
  readonly account: {
    grow(size: number, fanout: number): Promise<void>;
    keyPackage(): Promise<Keys>;
  };
  readonly options: {
    readonly folders: readonly number[];
    readonly fanout: number;
    readonly samples: number;
  };
  readonly pull: (
    keyPackage: Keys,
    expectedFolders: number,
  ) => Promise<ColdPullOutcome>;
  readonly traffic: () => PostgresTraffic;
  readonly http: () => HttpWireTraffic;
  readonly grown?: ((folders: number, durationMs: number) => void) | undefined;
  readonly measured: (measurement: HydrationMeasurement) => Promise<void>;
}): Promise<void> {
  const { account, options } = input;
  const keyPackage = await account.keyPackage();
  for (const folders of options.folders) {
    const started = performance.now();
    await account.grow(folders, options.fanout);
    input.grown?.(folders, Math.round(performance.now() - started));
    for (let sample = 1; sample <= options.samples; sample += 1) {
      const traffic = input.traffic();
      const http = input.http();
      const outcome = await input.pull(keyPackage, folders);
      await input.measured({
        ...outcome,
        sample,
        http: httpTrafficSince(input.http(), http),
        database: trafficSince(input.traffic(), traffic),
      });
    }
  }
}
