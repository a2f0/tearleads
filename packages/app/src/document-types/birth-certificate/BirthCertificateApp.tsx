import { BIRTH_CERTIFICATE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/birth-certificate/birthCertificateDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { BirthCertificate } from "./BirthCertificate";

export const BirthCertificateDocumentApp = createDocumentTypeApp(
  BIRTH_CERTIFICATE_DOCUMENT_KIND,
  BirthCertificate,
);
