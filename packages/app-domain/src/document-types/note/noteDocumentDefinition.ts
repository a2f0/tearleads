import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const APP_DEFAULT_DOCUMENT_KIND = "note" satisfies StoredDocumentKind;

export const noteDocumentProjectorDefinition: AppDocumentProjectorDefinition = {
  createLabel: "Note",
  kind: APP_DEFAULT_DOCUMENT_KIND,
  label: "note",
  project: projectDocumentWithRust,
  searchAliases: ["notes"],
  untitledTitle: "Untitled note",
};
