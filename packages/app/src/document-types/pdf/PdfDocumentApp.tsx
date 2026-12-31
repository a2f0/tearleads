import { PDF_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/pdf/pdfDocumentDefinition";
import { createFileDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { PAGE_COUNT_FIELD } from "../shared/file/fileDocumentReadFields";

export const PdfDocumentApp = createFileDocumentTypeApp(PDF_DOCUMENT_KIND, {
  extraFields: [PAGE_COUNT_FIELD],
  title: "PDF",
});
