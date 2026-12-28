import type { ComponentProps } from "react";
import { ContainerDocumentView } from "../../../../document-types/container-views/ContainerDocumentView";
import { DEFAULT_EXPLORER_ROUTE } from "../../routes";
import { useExplorerRouting } from "./ExplorerDocumentRowPlace";
import type { ExplorerRouting } from "./useExplorerDocumentRows";
import { useExplorerFolderPlace } from "./useExplorerFolderPlace";

const NO_ROUTING: ExplorerRouting = {
  route: DEFAULT_EXPLORER_ROUTE,
  setRoute: () => undefined,
};

/** A folder: its own document if it has one, or its contents. */
export function ExplorerFolderView(
  props: Omit<ComponentProps<typeof ContainerDocumentView>, "place">,
) {
  const routing = useExplorerRouting() ?? NO_ROUTING;
  const place = useExplorerFolderPlace({ ...routing, folderId: props.node.id });
  return <ContainerDocumentView {...props} place={place} />;
}
