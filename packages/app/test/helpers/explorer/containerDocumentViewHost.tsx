import { type ComponentProps, useState } from "react";
import { ContainerDocumentView } from "../../../src/document-types/container-views/ContainerDocumentView";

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
