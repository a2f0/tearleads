import type { ContinuityAssetReader } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import type { SeedProgressCallback } from "@tearleads/app-domain/providers/seed/seedSession";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import type { BrowserSeedOutcome } from "./browserSeedOutcome";
import { runEngineContinuitySeed } from "./engineSeedRunner";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

export interface RunBrowserContinuitySeedInput {
  readonly apiBaseUrl?: string | undefined;
  /** Override the default HTTP asset fetcher (used in tests). */
  readonly assetReader?: ContinuityAssetReader | undefined;
  readonly continuityAssetsUrl: string;
  /** Seeds and verifies through the Rust engine (`seedLocalContinuity` + `seedVerifyLocal`). */
  readonly engineClient?: EngineClient | null | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly peerLabel?: string | undefined;
  /** The roster members' derived accounts; null seeds without the roster. */
  readonly rosterAccounts?: SeedAccountHost | null | undefined;
  readonly sdk: Tearleads;
  readonly shareFoldersWithUserId?: string | null | undefined;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runBrowserContinuitySeed(
  input: RunBrowserContinuitySeedInput,
): Promise<BrowserSeedOutcome> {
  if (!input.engineClient) {
    throw new Error("Local engine client is not ready for seeding.");
  }
  if (input.rosterAccounts || input.shareFoldersWithUserId) {
    throw new Error(
      "Continuity roster and peer folder sharing are not yet supported on the Rust engine path.",
    );
  }
  return runEngineContinuitySeed({
    ...input,
    engineClient: input.engineClient,
  });
}
