import { spyOn } from "bun:test";
import { type ComponentProps, type ReactNode, useState } from "react";
import { ContainerDocumentView } from "../../../src/document-types/container-views/ContainerDocumentView";
import type { ContainerViewProps } from "../../../src/document-types/container-views/shared/containerViewTypes";
import { getDocumentTypeDefinition } from "../../../src/document-types/registry";
import type { RestoreList } from "../undoAfterEach";

/** A folder's view in a host that keeps its place, as Explorer's route does. */
export function ContainerDocumentViewHost(
  props: Omit<ComponentProps<typeof ContainerDocumentView>, "place">,
) {
  const [shown, setShown] = useState<
    "contents" | "document" | { readonly rowId: string }
  >("document");
  return (
    <ContainerDocumentView
      {...props}
      place={{
        rows: {
          backLabel: "Back to Document",
          closeRow: () => setShown("document"),
          openRow: (rowId) => setShown({ rowId }),
          openRowId: typeof shown === "object" ? shown.rowId : null,
        },
        setShowContents: (contents) =>
          setShown(contents ? "contents" : "document"),
        showContents: shown === "contents",
      }}
    />
  );
}

/** Shows `View` as the view of a folder whose primary document is a contact. */
export function replaceContactView(
  restores: RestoreList,
  View: (props: ContainerViewProps) => ReactNode,
) {
  const spy = spyOn(
    getDocumentTypeDefinition("contact"),
    "ContainerView",
  ).mockImplementation(View);
  restores.push(() => spy.mockRestore());
}
