import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";

export interface EngineOrgSessionOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly tearleads?: Tearleads | undefined;
}

/**
 * Signs in for a request. Undefined when the caller did not give what that takes, so that
 * such a request starts at once.
 */
export function signInForRequest(
  client: EngineClient,
  options: EngineOrgSessionOptions | undefined,
): Promise<void> | undefined {
  return options?.tearleads && options.apiBaseUrl
    ? ensureAuthenticatedEngineSyncSession(
        client,
        options.apiBaseUrl,
        options.tearleads,
      )
    : undefined;
}
