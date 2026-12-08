import { JSON_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { JsonFileDocument } from "./JsonFileDocument";

export const JsonFileDocumentApp = createDocumentTypeApp(
  JSON_FILE_DOCUMENT_KIND,
  JsonFileDocument,
);
