import {
  createFileDocumentType,
  readPdfDocumentFieldsFromRecord,
} from "../shared/fileDocumentDefinition";

export const PDF_DOCUMENT_KIND = "pdf";
const PDF_DOCUMENT_UNTITLED_TITLE = "Untitled PDF";

export const pdfDocumentProjectorDefinition = createFileDocumentType({
  createLabel: "PDF",
  kind: PDF_DOCUMENT_KIND,
  label: "PDF",
  readFields: readPdfDocumentFieldsFromRecord,
  searchAliases: ["pdfs"],
  untitledTitle: PDF_DOCUMENT_UNTITLED_TITLE,
});
