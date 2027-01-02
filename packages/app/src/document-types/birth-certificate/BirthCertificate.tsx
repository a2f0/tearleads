import {
  BIRTH_CERTIFICATE_ATTACHMENT_SLOTS,
  readBirthCertificateFields,
} from "@tearleads/app-domain/document-types/birth-certificate/birthCertificateDocument";
import {
  BIRTH_CERTIFICATE_DOCUMENT_KIND,
  type BirthCertificateDocumentFields,
} from "@tearleads/app-domain/document-types/birth-certificate/birthCertificateDocumentDefinition";
import type { DocumentContextValue } from "@tearleads/client-sdk";
import { useId } from "react";
import { DocumentAttachmentSlots } from "../shared/DocumentAttachmentSlots";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
  useStructuredDocumentEditAction,
} from "../shared/structured/StructuredDocument";
import type { StructuredFieldSpan } from "../shared/structured/structuredDocumentLayout";
import { useAttachedStructuredDocument } from "../shared/structured/useAttachedStructuredDocument";

const FIELDS: ReadonlyArray<{
  key: keyof BirthCertificateDocumentFields;
  label: string;
  span?: StructuredFieldSpan;
  type: "text" | "date";
}> = [
  { key: "fullName", label: "Full Name", type: "text" },
  { key: "dateOfBirth", label: "Date of Birth", type: "date" },
  { key: "placeOfBirth", label: "Place of Birth", type: "text" },
  { key: "parentNames", label: "Parent Names", span: "wide", type: "text" },
  { key: "certificateNumber", label: "Certificate Number", type: "text" },
  { key: "issuingAuthority", label: "Issuing Authority", type: "text" },
  { key: "issueDate", label: "Issue Date", type: "date" },
];

export function BirthCertificateFields(params: {
  fields: BirthCertificateDocumentFields;
  isEditing: boolean;
  disabled: boolean;
  onChange: (patch: Partial<BirthCertificateDocumentFields>) => void;
}) {
  const id = useId();
  if (!params.isEditing) {
    return (
      <StructuredDocumentReadFields
        fields={FIELDS.map(({ key, label, span }) => ({
          fieldKey: key,
          label,
          span,
          value: params.fields[key],
        }))}
      />
    );
  }
  return (
    <StructuredDocumentFields>
      {FIELDS.map(({ key, label, span, type }) => (
        <StructuredDocumentField
          key={key}
          inputId={`${id}-${key}`}
          label={label}
          span={span}
        >
          <input
            id={`${id}-${key}`}
            aria-label={`Birth certificate ${label.toLowerCase()}`}
            type={type}
            value={params.fields[key]}
            onChange={(event) => params.onChange({ [key]: event.target.value })}
            disabled={params.disabled}
            autoComplete="off"
          />
        </StructuredDocumentField>
      ))}
    </StructuredDocumentFields>
  );
}

export function BirthCertificateFieldsPane(params: {
  canWrite: boolean;
  fields: BirthCertificateDocumentFields;
  isEditing: boolean;
  ready: boolean;
  onToggleEditing: () => void;
  setStructuredFields: DocumentContextValue["setStructuredFields"];
}) {
  useStructuredDocumentEditAction({
    disabled: !params.ready || !params.canWrite,
    id: "birth-certificate-toggle-edit",
    isEditing: params.isEditing,
    onToggleEditing: params.onToggleEditing,
  });
  return (
    <BirthCertificateFields
      fields={params.fields}
      isEditing={params.isEditing && params.canWrite}
      disabled={!params.ready || !params.canWrite}
      onChange={(patch) => {
        if (params.canWrite)
          params.setStructuredFields(BIRTH_CERTIFICATE_DOCUMENT_KIND, patch);
      }}
    />
  );
}

export function BirthCertificate(params: {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  const doc = useAttachedStructuredDocument({
    ...params,
    documentLabel: "birth certificate",
    readFields: readBirthCertificateFields,
    slots: BIRTH_CERTIFICATE_ATTACHMENT_SLOTS,
  });
  return (
    <StructuredDocument
      attachments={<DocumentAttachmentSlots {...doc.slotsProps} />}
      fields={
        <BirthCertificateFieldsPane
          {...doc}
          onToggleEditing={doc.toggleEditing}
        />
      }
    />
  );
}
