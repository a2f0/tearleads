import type { Tearleads } from "@tearleads/client-sdk";

/** The API route a folder create is posted to. */
export const CREATE_WITH_METADATA_PATH = "/containers/with-metadata-document";

/** The Contacts system folders the pane's tree holds. */
export function contactsNodes(sdk: Tearleads) {
  return sdk.deviceFirst
    .open()
    .containerStore.getSnapshot()
    .nodes.filter(
      (node) => node.systemSlot != null && node.name === "Contacts",
    );
}
