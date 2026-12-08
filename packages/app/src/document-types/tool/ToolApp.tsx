import { toolDocumentProjectorDefinition } from "@tearleads/app-domain/document-types/tool/toolDocumentDefinition";
import { createEquipmentDocumentTypeApp } from "../shared/EquipmentDocument";

export const ToolDocumentApp = createEquipmentDocumentTypeApp(
  toolDocumentProjectorDefinition,
);
