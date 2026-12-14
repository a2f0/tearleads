import type { EngineClient } from "@tearleads/client-sdk";

/** The API route a folder create is posted to. */
export const CREATE_WITH_METADATA_PATH = "/containers/with-metadata-document";

/** The Contacts system folders persisted in the pane's Rust engine vault. */
export async function contactsNodes(client: EngineClient | null) {
  if (!client) {
    return [];
  }
  const res = await client.dispatch({ method: "listContainers" });
  if (res.kind !== "containers") {
    return [];
  }
  return res.containers.filter(
    (node) => node.systemSlot != null && node.displayName === "Contacts",
  );
}
