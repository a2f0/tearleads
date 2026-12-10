import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const EYEGLASS_PRESCRIPTION_DOCUMENT_KIND =
  "eyeglass_prescription" satisfies StoredDocumentKind;

export const PRESCRIPTION_FIELDS = [
  { key: "patientName", label: "Patient Name", type: "text" },
  { key: "prescriber", label: "Prescriber", type: "text" },
  { key: "issueDate", label: "Issue Date", type: "date" },
  { key: "expirationDate", label: "Expiration Date", type: "date" },
  { key: "rightSphere", label: "Right (OD) Sphere", type: "text" },
  { key: "rightCylinder", label: "Right (OD) Cylinder", type: "text" },
  { key: "rightAxis", label: "Right (OD) Axis", type: "text" },
  { key: "rightAdd", label: "Right (OD) Add", type: "text" },
  { key: "rightPrism", label: "Right (OD) Prism and Base", type: "text" },
  { key: "leftSphere", label: "Left (OS) Sphere", type: "text" },
  { key: "leftCylinder", label: "Left (OS) Cylinder", type: "text" },
  { key: "leftAxis", label: "Left (OS) Axis", type: "text" },
  { key: "leftAdd", label: "Left (OS) Add", type: "text" },
  { key: "leftPrism", label: "Left (OS) Prism and Base", type: "text" },
  { key: "pupillaryDistance", label: "Pupillary Distance (mm)", type: "text" },
] as const;

export function readPrescriptionFields(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<Record<string, string>> {
  return readProjectedFieldsWithRust(
    EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
    source,
    (_get, fields) => fields,
  );
}

const untitledTitle = "Untitled eyeglass prescription";

export const eyeglassPrescriptionDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Eyeglass Prescription",
    extractCalendarItems: extractDocumentCalendarWithRust,
    kind: EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
    label: "eyeglass prescription",
    project: projectDocumentWithRust,
    searchAliases: ["eyeglasses", "prescriptions"],
    untitledTitle,
  };
