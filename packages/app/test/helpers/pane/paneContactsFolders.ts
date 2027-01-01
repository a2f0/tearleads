import type { EngineClient } from "@tearleads/client-sdk";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { openExplorer } from "../dual-pane/dualPaneExplorerKit";
import { waitForCondition } from "../waitForCondition";
import {
  renderLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "./paneLifecycleTestUtils";

/** The API route a folder create is posted to. */
export const CREATE_WITH_METADATA_PATH = "/containers/with-metadata-document";

/**
 * Every container row in the engine's vault: `listContainers` with no
 * organization reads the whole `containers` table.
 */
export async function listVaultContainers(client: EngineClient) {
  const res = await client.dispatch({ method: "listContainers" });
  if (res.kind !== "containers") {
    throw new Error(`Unexpected listContainers result: ${res.kind}`);
  }
  return res.containers;
}

/** Whether a container is a Contacts system folder. */
export function isContactsNode(node: {
  readonly displayName: string | null;
  readonly systemSlot?: string | null | undefined;
}): boolean {
  return node.systemSlot != null && node.displayName === "Contacts";
}

/** The Contacts system folders persisted in the pane's Rust engine vault. */
export async function contactsNodes(client: EngineClient | null) {
  if (!client) {
    return [];
  }
  const res = await client.dispatch({ method: "listContainers" });
  if (res.kind !== "containers") {
    return [];
  }
  return res.containers.filter(isContactsNode);
}

/** Reopens a device, and waits until its only Contacts is the account's. */
export async function reopenOnAccountContacts(input: {
  readonly accountContactsId: string;
  readonly errorMessage: string;
  readonly hostConfig: AppHostConfig;
  readonly timeoutMs: number;
}) {
  const reloaded = renderLifecyclePane(input.hostConfig);
  await waitForLifecycleConnection(reloaded.sdk(), 1, reloaded.engineClient);
  await openExplorer(reloaded.pane);
  await waitForCondition(
    async () => {
      const contacts = await contactsNodes(reloaded.engineClient());
      return (
        contacts.length === 1 && contacts[0]?.id === input.accountContactsId
      );
    },
    input.errorMessage,
    input.timeoutMs,
  );
  await waitForLifecycleQuiet();
  return reloaded;
}
