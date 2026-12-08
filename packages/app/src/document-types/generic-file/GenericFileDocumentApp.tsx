import { GENERIC_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/generic-file/genericFileDocumentDefinition";
import { createFileDocumentTypeApp } from "../shared/createDocumentTypeApp";

export const GenericFileDocumentApp = createFileDocumentTypeApp(
  GENERIC_FILE_DOCUMENT_KIND,
  { title: "File" },
);
