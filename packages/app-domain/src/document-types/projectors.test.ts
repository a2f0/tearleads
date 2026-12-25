import { expect, test } from "bun:test";
import {
  deriveStoredDocumentTitle,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { projectDocumentWithRust } from "../utils/rustDocumentProjector.testUtils";
import { readContactFieldsFromRecord } from "./contact/contactDocumentDefinition";
import { readCreditCardFieldsFromRecord } from "./credit-card/creditCardDocumentDefinition";
import { readDriverLicenseFieldsFromRecord } from "./drivers-license/driverLicenseDocumentDefinition";
import { readPassportFieldsFromRecord } from "./passport/passportDocumentDefinition";

function projectDocument(
  documentKind: StoredDocumentKind,
  structuredFields: Readonly<Record<string, unknown>> = {},
  text = "",
) {
  return projectDocumentWithRust({
    documentKind,
    rows: [],
    structuredFields,
    text,
  });
}

test("plain note defaults to an untitled note", () => {
  expect(projectDocument("note")).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: {},
    title: "Untitled note",
  });
});

test("driver license fields project cleanly", () => {
  const projected = projectDocument("drivers_license", {
    expirationDate: "2030-05-01",
    licenseId: "D1234567",
  });

  expect(readDriverLicenseFieldsFromRecord(projected.structuredFields)).toEqual(
    {
      fields: {
        expirationDate: "2030-05-01",
        licenseId: "D1234567",
      },
      issues: [],
    },
  );
  expect(projected.title).toBe("Driver's License D1234567");
});

test("passport fields project cleanly", () => {
  const projected = projectDocument("passport", {
    expirationDate: "2030-05-01",
    fullName: "Ada Lovelace",
    issuingCountry: "United States",
    passportNumber: "P1234567",
  });

  expect(readPassportFieldsFromRecord(projected.structuredFields)).toEqual({
    fields: {
      expirationDate: "2030-05-01",
      fullName: "Ada Lovelace",
      issuingCountry: "United States",
      passportNumber: "P1234567",
    },
    issues: [],
  });
  expect(projected.title).toBe("Passport P1234567");
});

test("contact fields project as a structured document", () => {
  const projected = projectDocument("contact", {
    birthday: "1815-12-10",
    encapsulationPublicKey: "enc-pub",
    firstName: "Ada",
    isSelf: "1",
    lastName: "Lovelace",
    nickname: "Countess",
    userId: "user-1",
  });

  expect(readContactFieldsFromRecord(projected.structuredFields)).toEqual({
    fields: {
      birthday: "1815-12-10",
      encapsulationPublicKey: "enc-pub",
      firstName: "Ada",
      isSelf: "1",
      lastName: "Lovelace",
      nickname: "Countess",
      userId: "user-1",
    },
    issues: [],
  });
  expect(projected.title).toBe("Countess");
});

test("unnamed self contact title never shows the user id", () => {
  expect(
    projectDocument("contact", {
      isSelf: "1",
      userId: "self-user",
    }).title,
  ).toBe("Untitled contact");
});

test("file document fields derive titles from imported file metadata", () => {
  const image = projectDocument("image", {
    byteLength: "1024",
    fileName: "dl_front.jpeg",
    height: "768",
    mimeType: "image/jpeg",
    sourceLastModified: "2026-05-29T12:00:00.000Z",
    width: "1024",
  });
  const audio = projectDocument("audio", {
    byteLength: "4096",
    fileName: "sample.mp3",
    mimeType: "audio/mpeg",
  });
  const video = projectDocument("video", {
    fileName: "demo.mp4",
  });
  const pdf = projectDocument("pdf", {
    byteLength: "2048",
    fileName: "Skiff_Whitepaper_2023.pdf",
    mimeType: "application/pdf",
    pageCount: "",
    sourceLastModified: "",
  });
  const genericFile = projectDocument("generic_file", {
    byteLength: "512",
    fileName: "archive.bin",
    mimeType: "application/octet-stream",
    sourceLastModified: "",
  });

  expect(image).toMatchObject({
    structuredFields: {
      byteLength: "1024",
      fileName: "dl_front.jpeg",
      height: "768",
      mimeType: "image/jpeg",
      sourceLastModified: "2026-05-29T12:00:00.000Z",
      width: "1024",
    },
    title: "dl_front.jpeg",
  });
  expect(audio.title).toBe("sample.mp3");
  expect(video.title).toBe("demo.mp4");
  expect(pdf.title).toBe("Skiff_Whitepaper_2023.pdf");
  expect(genericFile.title).toBe("archive.bin");
});

test("JSON-shaped note text does not determine document kind", () => {
  const jsonShapedText = JSON.stringify({
    cardNumber: "4111 1111 1111 1234",
    cvvCode: "123",
    expirationDate: "2030-05",
    kind: "credit_card",
    nameOnCard: "Ada Lovelace",
    version: 1,
  });

  expect(projectDocument("note", {}, jsonShapedText)).toMatchObject({
    structuredFields: {},
    title: jsonShapedText,
  });
  expect(deriveStoredDocumentTitle(jsonShapedText)).toBe(jsonShapedText);
});

test("explicit structured kind projects independently of text", () => {
  expect(
    projectDocument(
      "credit_card",
      { cardNumber: "4111 1111 1111 1234" },
      "Plain text sidecar",
    ),
  ).toMatchObject({
    structuredFields: {
      cardNumber: "4111 1111 1111 1234",
      cvvCode: "",
      expirationDate: "",
      issuer: "",
      nameOnCard: "",
    },
    title: "Credit Card ending in 1234",
  });
});

// A kind no app registers, so the projector preserves whatever string fields it receives.
test("unknown structured document kinds preserve generic field state", () => {
  expect(
    projectDocument("example_record", {
      carrier: "Acme Mutual",
      policyId: "POL-123",
    }),
  ).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: {
      carrier: "Acme Mutual",
      policyId: "POL-123",
    },
    title: "Untitled example record",
  });
});

test("driver license date validation supports four-digit years below 100", () => {
  expect(
    readDriverLicenseFieldsFromRecord({
      expirationDate: "0023-01-01",
    }),
  ).toEqual({
    fields: {
      expirationDate: "0023-01-01",
      licenseId: "",
    },
    issues: [],
  });
});

test("expiration date validation reports malformed remote field values", () => {
  expect(
    readDriverLicenseFieldsFromRecord({
      expirationDate: "2030-02-31",
    }),
  ).toEqual({
    fields: {
      expirationDate: "2030-02-31",
      licenseId: "",
    },
    issues: [
      {
        field: "expirationDate",
        message: "Expected a calendar date in YYYY-MM-DD format.",
        value: "2030-02-31",
      },
    ],
  });

  expect(
    readCreditCardFieldsFromRecord({
      expirationDate: "2030-13",
    }),
  ).toEqual({
    fields: {
      cardNumber: "",
      cvvCode: "",
      expirationDate: "2030-13",
      issuer: "",
      nameOnCard: "",
    },
    issues: [
      {
        field: "expirationDate",
        message: "Expected a card expiration month in YYYY-MM format.",
        value: "2030-13",
      },
    ],
  });

  expect(
    readPassportFieldsFromRecord({
      expirationDate: "2030-02-31",
    }),
  ).toEqual({
    fields: {
      expirationDate: "2030-02-31",
      fullName: "",
      issuingCountry: "",
      passportNumber: "",
    },
    issues: [
      {
        field: "expirationDate",
        message: "Expected a calendar date in YYYY-MM-DD format.",
        value: "2030-02-31",
      },
    ],
  });
});
