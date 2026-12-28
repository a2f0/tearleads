import type { ComponentProps } from "react";
import { ContainerDocumentView } from "../../../../document-types/container-views/ContainerDocumentView";
import { useExplorerRouting } from "./ExplorerDocumentRowPlace";
import { useExplorerFolderPlace } from "./useExplorerFolderPlace";

/** A folder: its own document if it has one, or its contents. */
export function ExplorerFolderView(
  props: Omit<ComponentProps<typeof ContainerDocumentView>, "place">,
) {
  const routing = useExplorerRouting();
  if (!routing) {
    throw new Error("A folder's view needs Explorer's route.");
  }
  const place = useExplorerFolderPlace({ ...routing, folderId: props.node.id });
  return <ContainerDocumentView {...props} place={place} />;
}
