import {
  MEDICATION_DOCUMENT_KIND,
  MEDICATION_FIELDS,
  MEDICATION_SLOTS,
  type MedicationDocumentFields,
  readMedicationFieldValues,
} from "@tearleads/app-domain/document-types/medication/medicationDocumentDefinition";
import { MEDICATION_INTAKE_LOG } from "@tearleads/app-domain/document-types/medication/medicationIntakeLog";
import { useId, useMemo } from "react";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { DocumentAttachmentSlots } from "../shared/DocumentAttachmentSlots";
import { RowLogDocument } from "../shared/RowLogDocument";
import {
  StructuredDocument,
  StructuredDocumentField,
} from "../shared/structured/StructuredDocument";
import { StructuredDocumentFieldSheet } from "../shared/structured/StructuredDocumentFieldSheet";
import type { StructuredDocumentLayout } from "../shared/structured/structuredDocumentLayout";
import { useStructuredDocumentAttachments } from "../shared/structured/useAttachedStructuredDocument";
import { useTrackerDocument } from "../shared/tracker/useTrackerDocument";

type MedicationFieldKey = keyof MedicationDocumentFields;

const MEDICATION_LAYOUT: StructuredDocumentLayout<MedicationFieldKey> = {
  sections: [
    {
      fields: ["medicationName", "strength", "dosageForm", "directions"],
      title: "Prescription",
    },
    {
      fields: [
        "patientName",
        "prescriber",
        "pharmacy",
        "prescriptionNumber",
        "startDate",
        "endDate",
      ],
      title: "Dispensing",
    },
  ],
  spans: {
    directions: "full",
  },
};

/** What was prescribed, read or edited. */
function MedicationFields(params: {
  disabled: boolean;
  fields: MedicationDocumentFields;
  isEditing: boolean;
  onChange: (patch: Partial<MedicationDocumentFields>) => void;
  ready: boolean;
}) {
  const { disabled, fields, isEditing, onChange, ready } = params;
  const id = useId();

  return (
    <StructuredDocumentFieldSheet
      getKey={(field) => field.key}
      isEditing={isEditing}
      items={MEDICATION_FIELDS}
      layout={MEDICATION_LAYOUT}
      renderEditField={(field, span) => {
        const inputId = `${id}-${field.key}`;
        return (
          <StructuredDocumentField
            key={field.key}
            inputId={inputId}
            label={field.label}
            span={span}
          >
            <input
              id={inputId}
              type={"type" in field ? field.type : "text"}
              value={fields[field.key]}
              placeholder={
                ready
                  ? "placeholder" in field
                    ? field.placeholder
                    : undefined
                  : "Loading..."
              }
              autoComplete="off"
              disabled={disabled}
              onChange={(event) =>
                onChange({ [field.key]: event.target.value })
              }
            />
          </StructuredDocumentField>
        );
      }}
      renderReadField={(field, span) => ({
        fieldKey: field.key,
        label: field.label,
        span,
        value: fields[field.key],
      })}
    />
  );
}

function Medication(params: {
  containerId: string | null;
  initialEditing?: boolean | undefined;
  localId: string;
}) {
  const tracker = useTrackerDocument(params.initialEditing);
  const fields = useMemo(
    () => readMedicationFieldValues(tracker.structuredFields),
    [tracker.structuredFields],
  );
  const slotsProps = useStructuredDocumentAttachments({
    containerId: params.containerId,
    documentLabel: "medication",
    isEditing: tracker.isEditing,
    localId: params.localId,
    slots: MEDICATION_SLOTS,
  });
  const fieldProps = {
    fields,
    onChange: (patch: Partial<MedicationDocumentFields>) =>
      tracker.setFields(MEDICATION_DOCUMENT_KIND, patch),
    ready: tracker.ready,
  };

  return (
    <StructuredDocument
      attachments={<DocumentAttachmentSlots {...slotsProps} />}
      fields={
        <RowLogDocument
          definition={MEDICATION_INTAKE_LOG}
          editActionId="medication-toggle-edit"
          renderFields={({ controlsDisabled, isEditing }) => (
            <MedicationFields
              {...fieldProps}
              disabled={isEditing ? controlsDisabled : true}
              isEditing={isEditing}
            />
          )}
          tracker={tracker}
        />
      }
    />
  );
}

export const MedicationDocumentApp = createDocumentTypeApp(
  MEDICATION_DOCUMENT_KIND,
  Medication,
);
