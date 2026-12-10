import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { DocumentAttachmentSlot } from "../shared/documentAttachmentUtils";
import type { AppDocumentProjectorDefinition } from "../types";

export const MEDICATION_DOCUMENT_KIND =
  "medication" satisfies StoredDocumentKind;

// What was prescribed. Doses actually taken are the intake log's rows, so the
// directions stay the prescriber's words however the log is kept.
export const MEDICATION_FIELDS = [
  { key: "medicationName", label: "Medication", placeholder: "Lisinopril" },
  { key: "strength", label: "Strength", placeholder: "10 mg" },
  { key: "dosageForm", label: "Form", placeholder: "Tablet" },
  {
    key: "directions",
    label: "Directions",
    placeholder: "Take 1 tablet by mouth once daily",
  },
  { key: "patientName", label: "Patient" },
  { key: "prescriber", label: "Prescriber" },
  { key: "pharmacy", label: "Pharmacy" },
  { key: "prescriptionNumber", label: "Rx Number" },
  { key: "startDate", label: "Start Date", type: "date" },
  { key: "endDate", label: "End Date", type: "date" },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  placeholder?: string;
  type?: "date";
}>;

type MedicationFieldKey = (typeof MEDICATION_FIELDS)[number]["key"];
export type MedicationDocumentFields = Record<MedicationFieldKey, string>;

export function readMedicationFieldValues(
  source: Readonly<Record<string, unknown>>,
): MedicationDocumentFields {
  return readProjectedFieldsWithRust(
    MEDICATION_DOCUMENT_KIND,
    source,
    (get) => ({
      directions: get("directions"),
      dosageForm: get("dosageForm"),
      endDate: get("endDate"),
      medicationName: get("medicationName"),
      patientName: get("patientName"),
      pharmacy: get("pharmacy"),
      prescriber: get("prescriber"),
      prescriptionNumber: get("prescriptionNumber"),
      startDate: get("startDate"),
      strength: get("strength"),
    }),
  ).fields;
}

const untitledTitle = "Untitled medication";

export const MEDICATION_SLOTS: ReadonlyArray<DocumentAttachmentSlot> = [
  { label: "Label", slotId: "label" },
  { accept: "image-or-pdf", label: "Prescription", slotId: "prescription" },
];

export const medicationDocumentProjectorDefinition = {
  createLabel: "Medication",
  kind: MEDICATION_DOCUMENT_KIND,
  label: "medication",
  project: projectDocumentWithRust,
  searchAliases: ["medications"],
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
