import { seedDisasterRecovery } from "@tearleads/app-domain/providers/seed/seedDisasterRecovery";
import {
  type SeedProgressCallback,
  throwIfSeedAborted,
} from "@tearleads/app-domain/providers/seed/seedSession";
import type { Tearleads } from "@tearleads/client-sdk";
import { type BrowserSeedOutcome, plural } from "./browserSeedOutcome";
import { createLiveSeedSession } from "./liveSeedSession";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

export interface RunBrowserDisasterRecoverySeedInput {
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runBrowserDisasterRecoverySeed(
  input: RunBrowserDisasterRecoverySeedInput,
): Promise<BrowserSeedOutcome> {
  const { log, onProgress, sdk, signal, trace } = input;
  throwIfSeedAborted(signal);
  const session = createLiveSeedSession({
    log,
    onExpectedFailure: trace?.expectedFailure,
    sdk,
    signal,
  });
  const result = await seedDisasterRecovery(session, { onProgress });
  throwIfSeedAborted(signal);
  trace?.phase("remote-fixtures-done");
  trace?.summary({
    documents: result.documents,
    incidents: result.incidents,
    kind: "disaster-recovery",
  });
  return {
    details: [
      `Seeded the Disaster Recovery folder with ${plural(result.documents, "note")}.`,
      `Recorded ${plural(result.incidents, "security incident")} in this device's ledger. Open the Security tab to inspect them.`,
    ],
    summary: `Seeded disaster recovery fixtures (${plural(result.incidents, "incident")}).`,
  };
}
