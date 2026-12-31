import { VIDEO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/video/videoDocumentDefinition";
import { createFileDocumentTypeApp } from "../shared/createDocumentTypeApp";
import {
  DIMENSIONS_FIELD,
  DURATION_FIELD,
} from "../shared/file/fileDocumentReadFields";

export const VideoDocumentApp = createFileDocumentTypeApp(VIDEO_DOCUMENT_KIND, {
  extraFields: [DURATION_FIELD, DIMENSIONS_FIELD],
  title: "Video",
});
