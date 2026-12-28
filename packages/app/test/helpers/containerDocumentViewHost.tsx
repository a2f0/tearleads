import { type ComponentProps, useState } from "react";
import { ContainerDocumentView } from "../../src/document-types/container-views/ContainerDocumentView";

/** A folder's view in a host that keeps its place, as Explorer's route does. */
export function ContainerDocumentViewHost(
  props: Omit<ComponentProps<typeof ContainerDocumentView>, "place">,
) {
  const [openRowId, openRow] = useState<string | null>(null);
  const [showContents, setShowContents] = useState(false);
  return (
    <ContainerDocumentView
      {...props}
      place={{
        rows: {
          backLabel: "Back to Document",
          closeRow: () => openRow(null),
          openRow,
          openRowId,
        },
        setShowContents,
        showContents,
      }}
    />
  );
}
