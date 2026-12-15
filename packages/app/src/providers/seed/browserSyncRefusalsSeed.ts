import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import type { SeedProgressCallback } from "@tearleads/app-domain/providers/seed/seedSession";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import type { BrowserSeedOutcome } from "./browserSeedOutcome";
import { runEngineSyncRefusalsSeed } from "./engineSeedRunner";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

export interface RunBrowserSyncRefusalsSeedInput {
  /** Writes local refusal fixtures through the Rust engine (`seedLocalSyncRefusals`). */
  readonly engineClient?: EngineClient | null | undefined;
  /** Live sync-mode reader so restoring after the offline write respects mid-run toggles. */
  readonly getConfiguredSyncEnabled?: (() => boolean) | undefined;
  /**
   * The derived read-only collaborator's account. With it, a remote run also
   * has that account share its Read-Only Shared Refusals folder read-only.
   */
  readonly collaboratorAccounts?: SeedAccountHost | null | undefined;
  /** When false, skip server-side Trash/Guide fixtures and write local SQLite fixtures only. */
  readonly includeRemote?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runBrowserSyncRefusalsSeed(
  input: RunBrowserSyncRefusalsSeedInput,
): Promise<BrowserSeedOutcome> {
  if (!input.engineClient) {
    throw new Error("Local engine client is not ready for seeding.");
  }
  const includeRemote = input.includeRemote ?? true;
  if (includeRemote || input.collaboratorAccounts) {
    throw new Error(
      "Remote and collaborator sync-refusal seeding are not yet supported on the Rust engine path; run local-only sync refusals instead.",
    );
  }
  return runEngineSyncRefusalsSeed({
    engineClient: input.engineClient,
    log: input.log,
    onProgress: input.onProgress,
    sdk: input.sdk,
    signal: input.signal,
    trace: input.trace,
  });
}
