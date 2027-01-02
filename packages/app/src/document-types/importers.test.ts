import { expect, test } from "bun:test";
import {
  createBlobByteSource,
  readBlobByteSource,
} from "@tearleads/client-sdk";
import {
  BINARY_FILE_IMPORT_MAX_BYTES,
  getDocumentFileImporter,
  TEXT_FILE_IMPORT_MAX_BYTES,
} from "./importers";

const TEXT_ENCODER = new TextEncoder();

function createFile(
  name: string,
  content: BlobPart,
  options: FilePropertyBag = {},
): File {
  return new File([content], name, {
    lastModified: Date.UTC(2026, 4, 29, 12, 0, 0),
    ...options,
  });
}

function classify(cases: ReadonlyArray<[fileName: string, type: string]>) {
  return cases.map(
    ([fileName, type]) =>
      getDocumentFileImporter(createFile(fileName, "x", { type })).documentKind,
  );
}

test("file importers classify by MIME type before extension", () => {
  expect(
    classify([
      ["looks-like-a.pdf", "audio/mpeg"],
      ["looks-like-a.mp3", "video/mp4"],
      ["looks-like-a.mp3", "application/pdf"],
      ["contacts.bin", "text/csv"],
      ["config.bin", "application/json"],
    ]),
  ).toEqual(["audio", "video", "pdf", "note", "json_file"]);
});

const kindByFileName = {
  "dl_front.jpeg": "image",
  "logo.svg": "image",
  "Skiff_Whitepaper_2023.pdf": "pdf",
  "voice.mp3": "audio",
  "clip.webm": "video",
  "contacts.csv": "note",
  "config.json": "json_file",
  ".env.local": "env_file",
  "app.env.local": "env_file",
  "my.env.file.txt": "note",
  "archive.bin": "generic_file",
};

test("file importers classify by extension when MIME type is unavailable", () => {
  const fileNames = Object.keys(kindByFileName);
  expect(classify(fileNames.map((fileName) => [fileName, ""]))).toEqual(
    Object.values(kindByFileName),
  );
});

test("text files import as note text without attachments", async () => {
  const file = createFile("contacts.csv", "name,email\nAda,ada@example.test", {
    type: "text/csv",
  });
  const importer = getDocumentFileImporter(file);

  const result = await importer.importFile(file);

  expect(importer.maxByteLength).toBe(TEXT_FILE_IMPORT_MAX_BYTES);
  expect(result).toEqual({
    attachment: null,
    documentKind: "note",
    initialText: "name,email\nAda,ada@example.test",
    structuredFields: {},
  });
});

test("JSON files import as raw text with a filename title field", async () => {
  const jsonText = '{\n  "enabled": true\n}';
  const file = createFile("config.json", jsonText, {
    type: "application/json",
  });
  const importer = getDocumentFileImporter(file);

  const result = await importer.importFile(file);

  expect(importer.maxByteLength).toBe(TEXT_FILE_IMPORT_MAX_BYTES);
  expect(result).toEqual({
    attachment: null,
    documentKind: "json_file",
    initialText: jsonText,
    structuredFields: {
      fileName: "config.json",
    },
  });
});

test("env files import as key value documents before text MIME handling", async () => {
  const file = createFile(
    ".env.local",
    [
      "API_URL=https://api.example.test",
      "export DEBUG=true",
      "# ignored",
      'QUOTED="hello world"',
    ].join("\n"),
    { type: "text/plain" },
  );
  const importer = getDocumentFileImporter(file);

  const result = await importer.importFile(file);

  expect(importer.maxByteLength).toBe(TEXT_FILE_IMPORT_MAX_BYTES);
  expect(result).toEqual({
    attachment: null,
    documentKind: "env_file",
    initialText: "",
    rows: [
      { key: "API_URL", value: "https://api.example.test" },
      { key: "DEBUG", value: "true" },
      { key: "QUOTED", value: "hello world" },
    ],
    structuredFields: {
      fileName: ".env.local",
    },
  });
});

const binaryFiles = [
  {
    documentKind: "image",
    fileName: "dl_front.jpeg",
    kindFields: {},
    mimeType: "image/jpeg",
    name: "binary file importers attach original bytes and stable metadata",
  },
  {
    documentKind: "video",
    fileName: "demo.mp4",
    kindFields: { durationMs: "", height: "", width: "" },
    mimeType: "video/mp4",
    name: "video file importer attaches original bytes and stable metadata",
  },
];

for (const expected of binaryFiles) {
  test(expected.name, async () => {
    const { fileName, mimeType } = expected;
    const bytes = TEXT_ENCODER.encode(`${expected.documentKind}-bytes`);
    const file = createFile(fileName, bytes, { type: mimeType });
    const importer = getDocumentFileImporter(file);

    const result = await importer.importFile(file);

    expect(importer.maxByteLength).toBe(BINARY_FILE_IMPORT_MAX_BYTES);
    expect(result.documentKind).toBe(expected.documentKind);
    expect(result.initialText).toBe("");
    expect(result.structuredFields).toMatchObject({
      byteLength: String(bytes.byteLength),
      fileName,
      mimeType,
      sourceLastModified: "2026-05-29T12:00:00.000Z",
      ...expected.kindFields,
    });
    expect(result.attachment?.name).toBe(fileName);
    expect(result.attachment?.mimeType).toBe(mimeType);
    const attachmentBytes = result.attachment
      ? await readBlobByteSource(createBlobByteSource(result.attachment.bytes))
      : null;
    expect(Array.from(attachmentBytes ?? [])).toEqual(Array.from(bytes));
  });
}

test("binary file importers prefer extension metadata for generic octet-stream drops", async () => {
  const file = createFile("Skiff_Whitepaper_2023.pdf", "pdf", {
    type: "application/octet-stream",
  });

  const result = await getDocumentFileImporter(file).importFile(file);

  expect(result.documentKind).toBe("pdf");
  expect(result.structuredFields).toMatchObject({
    mimeType: "application/pdf",
  });
  expect(result.attachment?.mimeType).toBe("application/pdf");
});

test("binary file importers tolerate invalid source modified timestamps", async () => {
  const file = createFile("corrupted.jpeg", "jpeg", { type: "image/jpeg" });
  Object.defineProperty(file, "lastModified", {
    value: Number.MAX_SAFE_INTEGER,
  });

  const result = await getDocumentFileImporter(file).importFile(file);

  expect(result.structuredFields).toMatchObject({
    sourceLastModified: "",
  });
});

test("svg image importer records dimensions when they are available in the source", async () => {
  const file = createFile(
    "logo.svg",
    '<!-- <svg width="10" height="20"> --><svg viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="50" /></svg>',
    { type: "image/svg+xml" },
  );

  const result = await getDocumentFileImporter(file).importFile(file);

  expect(result.documentKind).toBe("image");
  expect(result.structuredFields).toMatchObject({
    height: "480",
    width: "640",
  });
});

test("large image importers skip eager dimension reads", async () => {
  const svg = createFile("large.svg", "", { type: "image/svg+xml" });
  Object.defineProperty(svg, "size", {
    value: BINARY_FILE_IMPORT_MAX_BYTES,
  });
  Object.defineProperty(svg, "text", {
    value: async () => {
      throw new Error("Large SVG metadata must not read the whole file.");
    },
  });

  const originalCreateImageBitmap = Object.getOwnPropertyDescriptor(
    globalThis,
    "createImageBitmap",
  );
  let bitmapReads = 0;
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: async () => {
      bitmapReads += 1;
      throw new Error("Large raster metadata must not decode the whole file.");
    },
  });
  const png = createFile("large.png", "", { type: "image/png" });
  Object.defineProperty(png, "size", {
    value: BINARY_FILE_IMPORT_MAX_BYTES,
  });

  try {
    const [svgResult, pngResult] = await Promise.all([
      getDocumentFileImporter(svg).importFile(svg),
      getDocumentFileImporter(png).importFile(png),
    ]);
    expect(svgResult.structuredFields).not.toHaveProperty("height");
    expect(pngResult.structuredFields).not.toHaveProperty("height");
    expect(bitmapReads).toBe(0);
  } finally {
    if (originalCreateImageBitmap) {
      Object.defineProperty(
        globalThis,
        "createImageBitmap",
        originalCreateImageBitmap,
      );
    } else {
      Reflect.deleteProperty(globalThis, "createImageBitmap");
    }
  }
});
