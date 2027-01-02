import type { DocumentAttachmentSlot } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { DocumentTypeAppProps } from "@tearleads/app-domain/document-types/types";
import type { DocumentContextValue } from "@tearleads/client-sdk";
import type { ComponentType } from "react";
import {
  createDocumentTypeApp,
  type DocumentTypeContentProps,
  getKindName,
} from "../createDocumentTypeApp";
import { DocumentAttachmentSlots } from "../DocumentAttachmentSlots";
import {
  StructuredDocument,
  useStructuredDocumentEditAction,
} from "./StructuredDocument";
import type { StructuredDocumentFieldsProps } from "./StructuredInputFields";
import {
  type AttachedStructuredDocument,
  useAttachedStructuredDocument,
} from "./useAttachedStructuredDocument";

type StructuredDocumentKind = Parameters<
  DocumentContextValue["setStructuredFields"]
>[0];
type FieldValues = Readonly<Record<string, string>>;

/**
 * A document's fields, with their edit toggle in the toolbar. Edits are
 * written under `kind`.
 */
export function AttachedDocumentFields<Fields extends FieldValues>(params: {
  doc: Omit<AttachedStructuredDocument<Fields>, "slotsProps">;
  Fields: ComponentType<StructuredDocumentFieldsProps<Fields>>;
  kind: StructuredDocumentKind;
}) {
  const { doc, Fields, kind } = params;
  const { canWrite, isEditing, ready } = doc;
  const disabled = !ready || !canWrite;
  useStructuredDocumentEditAction({
    disabled,
    id: `${kind}-toggle-edit`,
    isEditing,
    onToggleEditing: doc.toggleEditing,
  });

  return (
    <Fields
      disabled={disabled}
      fields={doc.fields}
      isEditing={isEditing && canWrite}
      onChange={(patch) => {
        // A late edit must not reach a document that became read-only.
        if (canWrite) void doc.setStructuredFields(kind, patch);
      }}
      ready={ready}
    />
  );
}

/** The app of a document kind that is a few fields and its photos or files. */
export function createAttachedDocumentApp<
  Fields extends FieldValues,
>(definition: {
  /** Lowercase label used in attachment error messages, e.g. "passport". */
  readonly documentLabel: string;
  readonly Fields: ComponentType<StructuredDocumentFieldsProps<Fields>>;
  readonly kind: StructuredDocumentKind;
  readonly readFields: (source: Readonly<Record<string, unknown>>) => Fields;
  readonly slots: ReadonlyArray<DocumentAttachmentSlot>;
}): ComponentType<DocumentTypeAppProps> {
  function AttachedDocument(params: DocumentTypeContentProps) {
    const doc = useAttachedStructuredDocument({
      ...params,
      documentLabel: definition.documentLabel,
      readFields: definition.readFields,
      slots: definition.slots,
    });
    return (
      <StructuredDocument
        attachments={<DocumentAttachmentSlots {...doc.slotsProps} />}
        fields={
          <AttachedDocumentFields
            doc={doc}
            Fields={definition.Fields}
            kind={definition.kind}
          />
        }
      />
    );
  }

  const App = createDocumentTypeApp(definition.kind, AttachedDocument);
  App.displayName = `${getKindName(definition.kind)}DocumentApp`;
  return App;
}
