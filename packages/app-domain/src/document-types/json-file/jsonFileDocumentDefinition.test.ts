import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import { JSON_FILE_DOCUMENT_KIND } from "./jsonFileDocumentDefinition";

function projectJsonFile(
  fields: Readonly<Record<string, unknown>>,
  text: string,
) {
  return projectDocumentWithRust({
    documentKind: JSON_FILE_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text,
  });
}

test("JSON file fields derive titles from filename independently of raw JSON text", () => {
  const rawJson = '{\n  "enabled": true\n}';

  expect(projectJsonFile({ fileName: "config.json" }, rawJson)).toMatchObject({
    structuredFields: {
      fileName: "config.json",
    },
    title: "config.json",
  });

  expect(projectJsonFile({ fileName: "renamed.json" }, rawJson)).toMatchObject({
    title: "renamed.json",
  });
});
