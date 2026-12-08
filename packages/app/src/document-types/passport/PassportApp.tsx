import { PASSPORT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/passport/passportDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { Passport } from "./Passport";

export const PassportDocumentApp = createDocumentTypeApp(
  PASSPORT_DOCUMENT_KIND,
  Passport,
);
