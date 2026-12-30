import type {
  EngineOrgReadModelResult,
  EngineResolveDisplayIdentitiesInput,
  EngineResolveDisplayIdentitiesResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";

const EMPTY_DISPLAY_IDENTITIES: EngineResolveDisplayIdentitiesResult = {
  devices: [],
  users: [],
};

/**
 * Resolves user display names (from projected roster profiles) and own-device
 * labels in a single batched Rust SQLite query (`EngineOrgService/ResolveDisplayIdentities`).
 */
export async function resolveEngineDisplayIdentities(
  client: EngineClient,
  input: EngineResolveDisplayIdentitiesInput,
): Promise<EngineResolveDisplayIdentitiesResult> {
  const response = await client.dispatch({
    input,
    method: "resolveDisplayIdentities",
  });
  return response.kind === "displayIdentities"
    ? response.identities
    : EMPTY_DISPLAY_IDENTITIES;
}

/**
 * Extracts `userId -> displayName` from a Rust `GetOrgReadModel` response
 * (populated via a single SQLite join against projected roster profiles).
 */
export function extractEngineOrgDirectoryDisplayNames(
  readModel: EngineOrgReadModelResult,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const user of readModel.directoryUsers) {
    if (user.displayName && user.displayName.trim().length > 0) {
      names.set(user.userId, user.displayName.trim());
    }
  }
  return names;
}

/**
 * Canonical 8-character short identifier matching Rust `short_display_id`
 * (`display_identities.rs`).
 */
export function formatShortDisplayId(id: string): string {
  return id.trim().slice(0, 8);
}

/**
 * Canonical compact identifier with trailing ellipsis for ids longer than 12
 * characters, sharing the same 8-character prefix as [`formatShortDisplayId`].
 */
export function formatCompactDisplayId(id: string): string {
  const trimmed = id.trim();
  return trimmed.length > 12 ? `${trimmed.slice(0, 8)}…` : trimmed;
}
