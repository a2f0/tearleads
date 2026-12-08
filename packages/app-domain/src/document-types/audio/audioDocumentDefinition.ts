import {
  createFileDocumentType,
  readAudioDocumentFieldsFromRecord,
} from "../shared/fileDocumentDefinition";

export const AUDIO_DOCUMENT_KIND = "audio";
const AUDIO_DOCUMENT_UNTITLED_TITLE = "Untitled audio";

export const audioDocumentProjectorDefinition = createFileDocumentType({
  createLabel: "Audio",
  kind: AUDIO_DOCUMENT_KIND,
  label: "audio",
  readFields: readAudioDocumentFieldsFromRecord,
  untitledTitle: AUDIO_DOCUMENT_UNTITLED_TITLE,
});
