import type { DocumentTypeAppProps } from "@tearleads/app-domain/document-types/types";
import type { StoredDocumentKind } from "@tearleads/client-sdk";
import type { ComponentType } from "react";
import { DocumentsProvider } from "../../stores/documents/DocumentsProvider";
import { useDocumentDraft } from "../../stores/documents/useDocumentDraft";
import { FileDocument } from "./file/FileDocument";
import type { FileDocumentExtraField } from "./file/fileDocumentReadFields";

export interface DocumentTypeContentProps {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}

type DocumentsProviderComponent = ComponentType<
  Parameters<typeof DocumentsProvider>[0]
>;

/** A kind in PascalCase, for its app's display name. */
export function getKindName(kind: StoredDocumentKind): string {
  return kind
    .split("_")
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join("");
}

export function createDocumentTypeApp(
  initialDocumentKind: StoredDocumentKind | undefined,
  Document: ComponentType<DocumentTypeContentProps>,
  Provider: DocumentsProviderComponent = DocumentsProvider,
): ComponentType<DocumentTypeAppProps> {
  function DocumentTypeApp({
    containerId,
    documentId,
    initialEditing,
    localId,
    readOnly,
  }: DocumentTypeAppProps) {
    const { draft } = useDocumentDraft({
      containerId,
      documentKind: initialDocumentKind,
    });
    const resolvedLocalId = localId ?? documentId ?? draft.id;
    return (
      <Provider
        localId={resolvedLocalId}
        readOnly={readOnly}
        {...(containerId === undefined ? {} : { containerId })}
        {...(documentId === undefined ? {} : { documentId })}
        {...(initialDocumentKind === undefined ? {} : { initialDocumentKind })}
      >
        <Document
          containerId={containerId ?? null}
          initialEditing={initialEditing}
          localId={resolvedLocalId}
        />
      </Provider>
    );
  }

  DocumentTypeApp.displayName = `${Document.displayName ?? Document.name}App`;
  return DocumentTypeApp;
}

export function createFileDocumentTypeApp(
  initialDocumentKind: StoredDocumentKind,
  config: {
    extraFields?: ReadonlyArray<FileDocumentExtraField> | undefined;
    title: string;
  },
): ComponentType<DocumentTypeAppProps> {
  function FileDocumentType({ initialEditing }: DocumentTypeContentProps) {
    return <FileDocument {...config} initialEditing={initialEditing} />;
  }

  const App = createDocumentTypeApp(initialDocumentKind, FileDocumentType);
  App.displayName = `${getKindName(initialDocumentKind)}DocumentApp`;
  return App;
}
