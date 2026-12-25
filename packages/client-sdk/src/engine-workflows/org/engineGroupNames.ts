import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  ensureAuthenticatedEngineSyncSession,
  isEngineSyncAuthenticated,
} from "../auth/engineAuthSessionHelpers";
import { projectEngineDirectoryAndGroups } from "./engineOrgReadModelAdapter";

interface GroupNamesInput {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}

/** Has sync read the names of the organization's custom groups from now on. */
async function wantGroupNames(
  { apiBaseUrl, client, tearleads }: GroupNamesInput,
  organizationId: string,
): Promise<void> {
  const sameSignIn = tearleads.session.captureSignIn();
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  if (!(await isEngineSyncAuthenticated(client)) || !sameSignIn()) return;
  await client.dispatch({ method: "syncWantGroupNames", organizationId });
}

/**
 * The people and groups in `readModel`, to show them. A custom group whose name
 * this device has not read yet has none here. Sync then reads it, and reports the
 * `org-manager` slice as changed when it has it.
 */
export function showEngineDirectoryAndGroups(
  input: GroupNamesInput & {
    readonly readModel: EngineOrgReadModelResult;
    readonly userId: string;
  },
): OrganizationDirectoryAndGroups | null {
  const shown = projectEngineDirectoryAndGroups(input.readModel, input.userId);
  if (shown?.groups.some(({ isBuiltin }) => !isBuiltin)) {
    // Sync forgets this when it ends, so whoever reads the groups asks again.
    // That is also why it may fail here, for example without a connection.
    void wantGroupNames(input, shown.directory.organizationId).catch(
      () => undefined,
    );
  }
  return shown;
}
