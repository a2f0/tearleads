import { BLOOD_PRESSURE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { BloodPressure } from "./BloodPressure";

export const BloodPressureDocumentApp = createDocumentTypeApp(
  BLOOD_PRESSURE_DOCUMENT_KIND,
  BloodPressure,
);
