import { expect, test } from "bun:test";
import type {
  DocumentProjection,
  DocumentRowSummary,
} from "@tearleads/client-sdk";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import { VEHICLE_DOCUMENT_KIND } from "./vehicleDocumentDefinition";

function project(
  structuredFields: Record<string, string>,
  rows: DocumentRowSummary[] = [],
): DocumentProjection {
  return projectDocumentWithRust({
    documentKind: VEHICLE_DOCUMENT_KIND,
    rows,
    structuredFields,
    text: "",
  });
}

test("a vehicle projection keeps its registration and purchase details", () => {
  expect(project({}).title).toBe("Untitled vehicle");
  const fields = {
    year: "2021",
    make: "Toyota",
    model: "RAV4",
    vin: "JTMW1RFV0MD012345",
    licensePlate: "8ABC123",
    registrationRegion: "CA",
    expirationDate: "2027-03-31",
    purchaseDate: "2021-04-02",
    purchasePrice: "28450.00",
    purchaseCurrency: "USD",
    seller: "Valley Toyota",
  };
  expect(project(fields)).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: fields,
    title: "2021 Toyota RAV4",
  });
});

test("titles degrade from year, make, and model to the plate, never the VIN", () => {
  expect(project({ make: "Honda" }).title).toBe("Honda");
  expect(project({ licensePlate: "8ABC123", vin: "JTMW1" }).title).toBe(
    "Vehicle 8ABC123",
  );
  expect(project({ vin: "JTMW1RFV0MD012345" }).title).toBe("Untitled vehicle");
});

test("malformed vehicle fields are flagged and blanks are accepted", () => {
  expect(project({}).fieldValidationIssues).toEqual([]);
  expect(
    project({
      purchaseCurrency: "usd",
      purchaseDate: "2021-13-01",
      purchasePrice: "28,450",
      expirationDate: "next year",
      vin: "JTM-W1",
      year: "1885",
    }).fieldValidationIssues.map((issue) => issue.field),
  ).toEqual([
    "year",
    "vin",
    "expirationDate",
    "purchaseDate",
    "purchasePrice",
    "purchaseCurrency",
  ]);
});

test("each service row keeps its own unit and currency, and bad cells are flagged", () => {
  const rows: DocumentRowSummary[] = [
    {
      fields: {
        cost: "89.99",
        currency: "USD",
        odometer: "45120",
        odometerUnit: "mi",
        serviceDate: "2026-03-01",
        work: "Oil change",
      },
      id: "service-1",
    },
    {
      fields: {
        cost: "120,00",
        currency: "EUR",
        odometer: "72 000",
        odometerUnit: "miles",
        serviceDate: "2026-02-30",
        work: "Brakes",
      },
      id: "service-2",
    },
  ];
  expect(project({ make: "Toyota" }, rows).fieldValidationIssues).toEqual([
    {
      field: "rows[1].serviceDate",
      message: "Expected a calendar date in YYYY-MM-DD format.",
      value: "2026-02-30",
    },
    {
      field: "rows[1].odometer",
      message: "Expected a number like 45120.",
      value: "72 000",
    },
    {
      field: "rows[1].odometerUnit",
      message: "Expected one of mi, km.",
      value: "miles",
    },
    {
      field: "rows[1].cost",
      message: "Expected an amount like 1234.56.",
      value: "120,00",
    },
  ]);
});

test("a saved service whose work was cleared is reported", () => {
  expect(
    project({ make: "Toyota" }, [
      { fields: { serviceDate: "2026-03-01", work: "" }, id: "service-1" },
    ]).fieldValidationIssues,
  ).toEqual([
    { field: "rows[0].work", message: "Expected a value.", value: "" },
  ]);
});

test("legacy registrationExpirationDate key is ignored after flag-day rename", () => {
  const { expirationDate } = project({
    registrationExpirationDate: "2027-03-31",
  }).structuredFields;
  expect(expirationDate).toBe("");
});
