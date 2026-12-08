import { IMAGE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/image/imageDocumentDefinition";
import { createFileDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { DIMENSIONS_FIELD } from "../shared/fileDocumentReadFields";

export const ImageDocumentApp = createFileDocumentTypeApp(IMAGE_DOCUMENT_KIND, {
  extraFields: [DIMENSIONS_FIELD],
  title: "Image",
});
