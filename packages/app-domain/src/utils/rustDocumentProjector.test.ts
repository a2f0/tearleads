import { describe, expect, test } from "bun:test";
import { DocumentValueKind } from "@tearleads/core";
import {
  extractContactProjectionWithRust,
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
  readStringFieldValues,
  validateDocumentValueWithRust,
} from "./rustDocumentProjector";

describe("rustDocumentProjector", () => {
  test("encodes undefined and null without errors and preserves original JS non-string values in issues", () => {
    const nestedObject = { unexpected: true };
    const arrayValue = ["a", "b"];
    const projection = projectDocumentWithRust({
      documentKind: "credit_card",
      structuredFields: {
        cardNumber: 1234,
        cvvCode: arrayValue,
        expirationDate: "2030-13",
        issuer: nestedObject,
        nameOnCard: null,
      },
      text: "",
    });

    expect(projection.structuredFields).toEqual({
      cardNumber: "",
      cvvCode: "",
      expirationDate: "2030-13",
      issuer: "",
      nameOnCard: "",
    });
    expect(projection.fieldValidationIssues).toEqual([
      {
        field: "cardNumber",
        message: "Expected a string value.",
        value: 1234,
      },
      {
        field: "cvvCode",
        message: "Expected a string value.",
        value: arrayValue,
      },
      {
        field: "issuer",
        message: "Expected a string value.",
        value: nestedObject,
      },
      {
        field: "expirationDate",
        message: "Expected a card expiration month in YYYY-MM format.",
        value: "2030-13",
      },
    ]);

    const withUndefined = projectDocumentWithRust({
      documentKind: "credit_card",
      structuredFields: {
        cardNumber: undefined,
        issuer: "Acme",
      },
      text: "",
    });
    expect(withUndefined.fieldValidationIssues).toEqual([]);
    expect(withUndefined.title).toBe("Acme");
  });

  test("stripAvatarPhotoField omits avatarPhotoSlotId values and validation issues from readProjectedFieldsWithRust", () => {
    const raw = {
      avatarPhotoSlotId: 99,
      make: "DeWalt",
      model: "DCD771",
    };

    const stripped = readProjectedFieldsWithRust(
      "tool",
      raw,
      (_get, fields) => fields,
      { stripAvatarPhotoField: true },
    );
    expect(stripped.fields).not.toHaveProperty("avatarPhotoSlotId");
    expect(stripped.issues).toEqual([]);

    const unstripped = projectDocumentWithRust({
      documentKind: "tool",
      structuredFields: raw,
      text: "",
    });
    expect(unstripped.fieldValidationIssues).toEqual([
      {
        field: "avatarPhotoSlotId",
        message: "Expected a string value.",
        value: 99,
      },
    ]);

    const validAvatar = projectDocumentWithRust({
      documentKind: "tool",
      structuredFields: {
        avatarPhotoSlotId: "equipment-photos:0",
        make: "DeWalt",
      },
      text: "",
    });
    expect(validAvatar.structuredFields).toMatchObject({
      avatarPhotoSlotId: "equipment-photos:0",
    });
    expect(validAvatar.fieldValidationIssues).toEqual([]);
  });

  test("extracts secret-filtered search text, calendar items with source metadata, and contact projection rows", () => {
    const search = extractDocumentSearchWithRust({
      attachments: [{ mimeType: "text/plain", name: "keys.txt" }],
      documentKind: "passcode",
      rows: [
        {
          fields: { name: "PIN", protected: "true", value: "9999" },
          id: "r1",
        },
        {
          fields: { name: "Hint", protected: "", value: "pet name" },
          id: "r2",
        },
      ],
      structuredFields: {
        password: "secret-password",
        title: "Bank",
        username: "alice",
      },
      text: "body note",
      title: "Bank",
    });
    expect(search.attachmentText).toBe("keys.txt");
    expect(search.bodyText).toBe("body note");
    expect(search.structuredText).toContain("alice");
    expect(search.structuredText).toContain("pet name");
    expect(search.structuredText).not.toContain("secret-password");
    expect(search.structuredText).not.toContain("9999");

    const cal = extractDocumentCalendarWithRust({
      documentKind: "calendar",
      rows: [
        {
          fields: {
            allDay: "false",
            endDate: "2027-03-10",
            endTime: "11:00",
            startDate: "2027-03-10",
            startTime: "10:00",
            title: "Standup",
          },
          id: "ev-1",
        },
      ],
      structuredFields: {
        calendarName: "Work",
        color: "teal",
        description: "Team events",
        timeZone: "America/New_York",
      },
      title: "Work",
    });
    expect(cal.source).toEqual({
      color: "teal",
      description: "Team events",
      timeZone: "America/New_York",
    });
    expect(cal.items).toHaveLength(1);
    expect(cal.items[0]?.title).toBe("Standup");

    expect(
      extractDocumentCalendarWithRust({
        documentKind: "note",
        structuredFields: {},
        title: "Plain note",
      }),
    ).toEqual({ items: [] });

    expect(
      extractContactProjectionWithRust({
        birthday: "1992-05-01",
        encapsulationPublicKey: "   ",
        firstName: "Ada",
        isSelf: "true",
        lastName: "Lovelace",
        nickname: "Countess",
        userId: " user-42 ",
      }),
    ).toEqual({
      birthday: "1992-05-01",
      encapsulationPublicKey: null,
      firstName: "Ada",
      isSelf: true,
      lastName: "Lovelace",
      nickname: "Countess",
      userId: "user-42",
    });
  });

  test("readStringFieldValues matches Rust projected string fields without invoking WASM", () => {
    const raw = {
      calendarName: "Work",
      color: 123,
      description: null,
      timeZone: undefined,
    };
    const fast = readStringFieldValues(raw, (get) => ({
      calendarName: get("calendarName"),
      color: get("color"),
      description: get("description"),
      timeZone: get("timeZone"),
    }));
    const viaRust = readProjectedFieldsWithRust("calendar", raw, (get) => ({
      calendarName: get("calendarName"),
      color: get("color"),
      description: get("description"),
      timeZone: get("timeZone"),
    })).fields;
    expect(fast).toEqual(viaRust);
    expect(fast).toEqual({
      calendarName: "Work",
      color: "",
      description: "",
      timeZone: "",
    });
  });

  test("validates values consistently across repeated cached lookups and long uncached inputs", () => {
    const first = validateDocumentValueWithRust(
      DocumentValueKind.YEAR_MONTH_TO_LAST_DAY_ISO,
      "2028-02",
    );
    const second = validateDocumentValueWithRust(
      DocumentValueKind.YEAR_MONTH_TO_LAST_DAY_ISO,
      "2028-02",
    );
    expect(first).toEqual({ normalizedValue: "2028-02-29", valid: true });
    expect(second).toEqual(first);

    const longOrderKey = `${"a".repeat(200)}1`;
    expect(
      validateDocumentValueWithRust(DocumentValueKind.ORDER_KEY, longOrderKey),
    ).toEqual({ normalizedValue: null, valid: true });
    expect(
      validateDocumentValueWithRust(
        DocumentValueKind.ORDER_KEY,
        `${"a".repeat(200)}0`,
      ),
    ).toEqual({ normalizedValue: null, valid: false });
  });
});
