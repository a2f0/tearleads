import {
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const JSON_FILE_DOCUMENT_KIND = "json_file";
const JSON_FILE_UNTITLED_TITLE = "Untitled JSON file";

export type JsonFileDocumentFields = {
  fileName: string;
};

export function readJsonFileFields(
  fields: Readonly<Record<string, unknown>>,
): JsonFileDocumentFields {
  return readProjectedFieldsWithRust(
    JSON_FILE_DOCUMENT_KIND,
    fields,
    (get) => ({
      fileName: get("fileName"),
    }),
  ).fields;
}

export const jsonFileDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "JSON File",
    kind: JSON_FILE_DOCUMENT_KIND,
    label: "JSON file",
    project: projectDocumentWithRust,
    searchAliases: ["files"],
    untitledTitle: JSON_FILE_UNTITLED_TITLE,
  };
