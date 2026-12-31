import { AUDIO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/audio/audioDocumentDefinition";
import { createFileDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { DURATION_FIELD } from "../shared/file/fileDocumentReadFields";

export const AudioDocumentApp = createFileDocumentTypeApp(AUDIO_DOCUMENT_KIND, {
  extraFields: [DURATION_FIELD],
  title: "Audio",
});
