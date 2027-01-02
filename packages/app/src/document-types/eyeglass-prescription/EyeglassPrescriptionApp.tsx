import {
  EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
  PRESCRIPTION_FIELDS,
  readPrescriptionFields,
} from "@tearleads/app-domain/document-types/eyeglass-prescription/eyeglassPrescriptionDocumentDefinition";
import { useId, useMemo } from "react";
import { useDocument } from "../../stores/documents/DocumentsProvider";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import {
  StructuredDocument,
  StructuredDocumentField,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/structured/StructuredDocument";
import { StructuredDocumentFieldSheet } from "../shared/structured/StructuredDocumentFieldSheet";
import type { StructuredDocumentLayout } from "../shared/structured/structuredDocumentLayout";

type PrescriptionFieldKey = (typeof PRESCRIPTION_FIELDS)[number]["key"];

const EYEGLASS_PRESCRIPTION_LAYOUT: StructuredDocumentLayout<PrescriptionFieldKey> =
  {
    sections: [
      {
        fields: [
          "patientName",
          "prescriber",
          "issueDate",
          "expirationDate",
          "pupillaryDistance",
        ],
        title: "Prescription",
      },
      {
        fields: [
          "rightSphere",
          "rightCylinder",
          "rightAxis",
          "rightAdd",
          "rightPrism",
        ],
        title: "Right Eye (OD)",
      },
      {
        fields: [
          "leftSphere",
          "leftCylinder",
          "leftAxis",
          "leftAdd",
          "leftPrism",
        ],
        title: "Left Eye (OS)",
      },
    ],
  };

function EyeglassPrescription({
  initialEditing,
}: {
  initialEditing?: boolean | undefined;
}) {
  const id = useId();
  const { canWrite, ready, setStructuredFields, structuredFields } =
    useDocument();
  const { fields } = useMemo(
    () => readPrescriptionFields(structuredFields),
    [structuredFields],
  );
  const [isEditing, , toggleEditing] = useStructuredDocumentEditing(
    canWrite,
    initialEditing,
  );
  const disabled = !canWrite || !ready;
  useStructuredDocumentEditAction({
    disabled,
    id: "eyeglass-prescription-toggle-edit",
    isEditing,
    onToggleEditing: toggleEditing,
  });

  return (
    <StructuredDocument
      fields={
        <StructuredDocumentFieldSheet
          getKey={(field) => field.key}
          isEditing={isEditing && canWrite}
          items={PRESCRIPTION_FIELDS}
          layout={EYEGLASS_PRESCRIPTION_LAYOUT}
          renderEditField={({ key, label, type }, span) => (
            <StructuredDocumentField
              key={key}
              inputId={`${id}-${key}`}
              label={label}
              span={span}
            >
              <input
                id={`${id}-${key}`}
                type={type}
                value={fields[key] ?? ""}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                onChange={(event) =>
                  setStructuredFields(EYEGLASS_PRESCRIPTION_DOCUMENT_KIND, {
                    [key]: event.target.value,
                  })
                }
              />
            </StructuredDocumentField>
          )}
          renderReadField={({ key, label }, span) => ({
            fieldKey: key,
            label,
            span,
            value: fields[key],
          })}
        />
      }
    />
  );
}

export const EyeglassPrescriptionDocumentApp = createDocumentTypeApp(
  EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
  EyeglassPrescription,
);
