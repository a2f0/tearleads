import {
  createFileDocumentType,
  readVideoDocumentFieldsFromRecord,
} from "../shared/fileDocumentDefinition";

export const VIDEO_DOCUMENT_KIND = "video";
const VIDEO_DOCUMENT_UNTITLED_TITLE = "Untitled video";

export const videoDocumentProjectorDefinition = createFileDocumentType({
  createLabel: "Video",
  kind: VIDEO_DOCUMENT_KIND,
  label: "video",
  readFields: readVideoDocumentFieldsFromRecord,
  searchAliases: ["videos"],
  untitledTitle: VIDEO_DOCUMENT_UNTITLED_TITLE,
});
