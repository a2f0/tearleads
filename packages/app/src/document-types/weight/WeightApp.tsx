import { WEIGHT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { Weight } from "./Weight";

export const WeightDocumentApp = createDocumentTypeApp(
  WEIGHT_DOCUMENT_KIND,
  Weight,
);
