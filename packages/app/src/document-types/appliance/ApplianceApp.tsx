import { applianceDocumentProjectorDefinition } from "@tearleads/app-domain/document-types/appliance/applianceDocumentDefinition";
import { createEquipmentDocumentTypeApp } from "../shared/EquipmentDocument";

export const ApplianceDocumentApp = createEquipmentDocumentTypeApp(
  applianceDocumentProjectorDefinition,
);
