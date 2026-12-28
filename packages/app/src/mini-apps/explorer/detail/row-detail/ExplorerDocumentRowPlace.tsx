import { createContext, type PropsWithChildren, useContext } from "react";
import { DocumentRowPlace } from "../../../../document-types/shared/DocumentRowPlace";
import {
  type ExplorerRouting,
  type RoutedDocument,
  useExplorerDocumentRows,
} from "./useExplorerDocumentRows";

const ExplorerRoutingContext = createContext<ExplorerRouting | null>(null);

export const ExplorerRoutingProvider = ExplorerRoutingContext.Provider;

export function useExplorerRouting(): ExplorerRouting | null {
  return useContext(ExplorerRoutingContext);
}

function RoutedDocumentRowPlace({
  children,
  ...params
}: PropsWithChildren<ExplorerRouting & { document: RoutedDocument }>) {
  return (
    <DocumentRowPlace navigation={useExplorerDocumentRows(params)}>
      {children}
    </DocumentRowPlace>
  );
}

/** The open document's place, whose open row is part of Explorer's route. */
export function ExplorerDocumentRowPlace({
  children,
  document,
}: PropsWithChildren<{ document: RoutedDocument }>) {
  const routing = useExplorerRouting();
  return routing ? (
    <RoutedDocumentRowPlace {...routing} document={document}>
      {children}
    </RoutedDocumentRowPlace>
  ) : (
    <DocumentRowPlace>{children}</DocumentRowPlace>
  );
}
