import { CONTACT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { ContactDocument } from "./ContactDocument";

export const ContactDocumentApp = createDocumentTypeApp(
  CONTACT_DOCUMENT_KIND,
  ContactDocument,
);
