import type { EngineClient } from "@tearleads/client-sdk";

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
