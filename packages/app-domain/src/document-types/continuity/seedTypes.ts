import type { StoredDocumentKind } from "@tearleads/client-sdk";

// Declarative description of the data seeded into an account. Supplied by
// Continuity and written by the CLI's `seed` command (continuityDocuments, then
// writeContinuityDocument), which also seeds the screenshot run. Kept
// deliberately small: it maps to the mini-apps (Contacts / Notes / Explorer),
// not to raw SQLite rows, so authors never touch the encrypted schema.

export interface SeedContact {
  /** Continuity's character ID, stable across versions; groups cite it. */
  readonly id: string;
  readonly avatar?: Pick<SeedAttachment, "file" | "mimeType">;
  // Contact structured fields. Display name is DERIVED (nickname, else
  // "firstName lastName") — there is intentionally no displayName/email/phone.
  readonly fields: {
    readonly birthday?: string;
    readonly firstName?: string;
    readonly lastName?: string;
    readonly nickname?: string;
    readonly userId?: string;
  };
  /** Contact rows, such as `recordType: "postalAddress"` entries. */
  readonly rows?: readonly Readonly<Record<string, string>>[];
}

export interface SeedNote {
  // The whole note body. Its title is derived from the first non-empty line.
  readonly text: string;
}

export interface SeedAttachment {
  /** Fixture file name (resolved against the fixtures dir by the CLI). */
  readonly file: string;
  readonly mimeType: string;
  /**
   * Named slot for slotted document kinds (e.g. drivers_license: "front" /
   * "back"). Omit for single-attachment kinds like `image`, which append.
   */
  readonly slot?: string;
  /**
   * The document's avatar: a photo in its kind's photo gallery slot, which
   * the seeder selects through the kind's avatar field. At most one.
   */
  readonly avatar?: true;
}

export interface SeedFile {
  /** A non-note document kind, e.g. "image" | "drivers_license" | "pdf". */
  readonly kind: Exclude<StoredDocumentKind, "note">;
  readonly title?: string;
  /** Structured fields for the kind (e.g. fileName, licenseId, expirationDate). */
  readonly fields?: Readonly<Record<string, string>>;
  readonly attachments: readonly SeedAttachment[];
  /**
   * First-class document rows: tracker readings, service/intake logs, to-do
   * items, .env variables, or a passcode's extra attributes.
   */
  readonly rows?: readonly Readonly<Record<string, string>>[];
  /** Plain-text body for text-backed kinds such as `json_file`. */
  readonly text?: string;
}

/** An organization group: its name and the `id`s of its member contacts. */
export interface SeedGroup {
  readonly name: string;
  readonly members: readonly string[];
}

/** A line a group member appends to a folder note, signed in as themselves. */
export interface SeedNoteAddition {
  /** The member's contact `id`; a group that can write must include them. */
  readonly author: string;
  readonly text: string;
}

/** A folder note: the owner writes `text`, then each addition follows it. */
export interface SeedFolderNote extends SeedNote {
  readonly additions?: readonly SeedNoteAddition[];
}

/**
 * What a group member changes in a folder file, signed in as themselves: the
 * structured fields they set and the rows they append. A later addition may
 * overwrite a field, but no field returns to a value it held before.
 */
export interface SeedFileAddition {
  /** The member's contact `id`; a group that can write must include them. */
  readonly author: string;
  readonly fields?: Readonly<Record<string, string>>;
  readonly rows?: readonly Readonly<Record<string, string>>[];
}

/** A folder file: the owner writes it, then each addition follows in order. */
export interface SeedFolderFile extends SeedFile {
  readonly additions?: readonly SeedFileAddition[];
}

export type SeedFolderAccess = "read" | "write";

export type SeedCalendarColor =
  | "blue"
  | "green"
  | "amber"
  | "red"
  | "purple"
  | "teal"
  | "pink"
  | "slate";

export type SeedCalendarRepeat =
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "yearly";

/**
 * A date resolved relative to the seed date so seeded calendars populate the
 * current month without putting a real clock in Continuity's genesis output.
 */
export type SeedCalendarDateSpec =
  | { readonly kind: "offsetDays"; readonly days: number }
  | {
      readonly kind: "monthDay";
      readonly day: number;
      readonly monthOffset?: number;
    }
  | {
      readonly kind: "firstWeekdayOfMonth";
      readonly weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6;
      readonly monthOffset?: number;
    };

export interface SeedCalendarEvent {
  readonly title: string;
  readonly start: SeedCalendarDateSpec;
  readonly durationDays?: number;
  readonly allDay?: boolean;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly location?: string;
  readonly notes?: string;
  readonly repeat?: SeedCalendarRepeat;
  readonly repeatInterval?: number;
}

export interface SeedCalendar {
  readonly name: string;
  readonly description?: string;
  readonly color: SeedCalendarColor;
  readonly timeZone: string;
  readonly events: readonly SeedCalendarEvent[];
}

/** A folder under the account root, opened to the dataset's groups. */
export interface SeedFolder {
  readonly name: string;
  /** Seeded with the groups (`tearleads seed --roster`). */
  readonly grants?: readonly {
    readonly group: string;
    readonly access: SeedFolderAccess;
  }[];
  readonly notes?: readonly SeedFolderNote[];
  readonly files?: readonly SeedFolderFile[];
  readonly calendars?: readonly SeedCalendar[];
  /** Nested child folders inheriting this folder's grants. */
  readonly folders?: readonly SeedFolder[];
}

export interface SeedSpec {
  readonly schemaVersion: 8;
  /**
   * Fixed BIP39 seed phrase of the account the screenshot run seeds and signs
   * in as. Its deterministic signing key makes the Contacts system slot,
   * HMAC(definition, signingPrivateKey), reproducible, so a browser that
   * imports the same phrase resolves the seeded Contacts container. Must be a
   * valid phrase.
   */
  readonly identitySeedPhrase: string;
  readonly contacts?: readonly SeedContact[];
  readonly notes?: readonly SeedNote[];
  readonly files?: readonly SeedFile[];
  /** Seeded only on request (`tearleads seed --roster`). */
  readonly groups?: readonly SeedGroup[];
  /** Created under the root; grants and additions need the groups. */
  readonly folders?: readonly SeedFolder[];
}
