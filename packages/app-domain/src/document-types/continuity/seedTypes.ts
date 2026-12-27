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
  /** Additional gallery photos stored in the repeatable `contact-photos` slot. */
  readonly photos?: readonly Pick<SeedAttachment, "file" | "mimeType">[];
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
  /** Optional stable symbolic ID for multi-folder linking and favorites. */
  readonly id?: string;
  // The whole note body. Its title is derived from the first non-empty line.
  readonly text: string;
  /** Optional unslotted attachments rendered by NoteAttachmentsPanel. */
  readonly attachments?: readonly SeedAttachment[];
  readonly favorite?: true;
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
  /** Optional stable symbolic ID for multi-folder linking and primary documents. */
  readonly id?: string;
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
  readonly favorite?: true;
}

/** An organization group: its name and the `id`s of its member contacts. */
export interface SeedGroup {
  readonly name: string;
  readonly members: readonly string[];
}

/** A line a member with write access appends to a folder note, signed in as themselves. */
export interface SeedNoteAddition {
  /** The member's contact `id`; must have write access via a group or direct user grant. */
  readonly author: string;
  readonly text: string;
}

/** A folder note: the owner writes `text`, then each addition follows it. */
export interface SeedFolderNote extends SeedNote {
  readonly additions?: readonly SeedNoteAddition[];
}

/**
 * What a member with write access changes in a folder file, signed in as
 * themselves: the structured fields they set and the rows they append. A later
 * addition may overwrite a field, but no field returns to a value it held before.
 */
export interface SeedFileAddition {
  /** The member's contact `id`; must have write access via a group or direct user grant. */
  readonly author: string;
  readonly fields?: Readonly<Record<string, string>>;
  readonly rows?: readonly Readonly<Record<string, string>>[];
}

/** A folder file: the owner writes it, then each addition follows in order. */
export interface SeedFolderFile extends SeedFile {
  readonly additions?: readonly SeedFileAddition[];
}

export type SeedFolderAccess = "read" | "write";

/**
 * Access granted on a folder to either an organization group (`group` name) or
 * an individual roster user (`user` contact ID). Optional `grantedBy` names a
 * co-admin in `spec.admins` who provisions the grant under their own account.
 */
export type SeedFolderGrant =
  | {
      readonly group: string;
      readonly user?: never;
      readonly access: SeedFolderAccess;
      readonly grantedBy?: string;
    }
  | {
      readonly user: string;
      readonly group?: never;
      readonly access: SeedFolderAccess;
      readonly grantedBy?: string;
    };

export type SeedCalendarColor =
  "blue" | "green" | "amber" | "red" | "purple" | "teal" | "pink" | "slate";

export type SeedCalendarRepeat =
  "daily" | "weekdays" | "weekly" | "monthly" | "yearly";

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
  readonly exdates?: readonly SeedCalendarDateSpec[];
  readonly repeatUntil?: SeedCalendarDateSpec;
}

/** Events a member with write access adds to a shared calendar under their own account. */
export interface SeedCalendarAddition {
  readonly author: string;
  readonly events: readonly SeedCalendarEvent[];
}

export interface SeedCalendar {
  readonly name: string;
  readonly description?: string;
  readonly color: SeedCalendarColor;
  readonly timeZone: string;
  readonly events: readonly SeedCalendarEvent[];
  readonly additions?: readonly SeedCalendarAddition[];
}

/** A folder under the account root, shared with groups or individual users. */
export interface SeedFolder {
  readonly name: string;
  /** Optional Tearleads theme icon ID (`theme:<icon-name>`). */
  readonly icon?: string;
  readonly favorite?: true;
  /** Seeded with the roster (`tearleads seed --roster`). */
  readonly grants?: readonly SeedFolderGrant[];
  readonly notes?: readonly SeedFolderNote[];
  readonly files?: readonly SeedFolderFile[];
  readonly calendars?: readonly SeedCalendar[];
  /** Existing contact or document IDs linked into this folder (multi-folder DAG). */
  readonly linkedDocuments?: readonly string[];
  /** Primary document ID for specialized container views (e.g. ContactContainerView). */
  readonly primaryDocument?: string;
  /** Nested child folders inheriting this folder's grants. */
  readonly folders?: readonly SeedFolder[];
}

/** Soft-deleted documents placed in the organization's Trash system container. */
export interface SeedTrash {
  readonly notes?: readonly SeedNote[];
  readonly files?: readonly SeedFile[];
}

/** A folder shared inbound by an external peer organization. */
export interface SeedExternalShareFolder {
  readonly name: string;
  readonly icon?: string;
  readonly access: SeedFolderAccess;
  readonly notes?: readonly SeedNote[];
  readonly files?: readonly SeedFile[];
  readonly calendars?: readonly SeedCalendar[];
}

/** A peer organization sharing folders inbound with the seeded owner. */
export interface SeedExternalShare {
  readonly owner: string;
  readonly organizationName: string;
  readonly folders: readonly SeedExternalShareFolder[];
}

export interface SeedSpec {
  readonly schemaVersion: 10;
  /**
   * Fixed BIP39 seed phrase of the account the screenshot run seeds and signs
   * in as. Its deterministic signing key makes the Contacts system slot,
   * HMAC(definition, signingPrivateKey), reproducible, so a browser that
   * imports the same phrase resolves the seeded Contacts container. Must be a
   * valid phrase.
   */
  readonly identitySeedPhrase: string;
  /** Display name written to the owner's `organization_profile` document. */
  readonly organizationName?: string;
  /** Owner self-contact seeded into Contacts as `isSelf: "1"`. */
  readonly owner?: SeedContact;
  readonly contacts?: readonly SeedContact[];
  readonly notes?: readonly SeedNote[];
  readonly files?: readonly SeedFile[];
  /** Seeded only on request (`tearleads seed --roster`). */
  readonly groups?: readonly SeedGroup[];
  /** Contact IDs promoted to organization admins alongside the owner (`--roster`). */
  readonly admins?: readonly string[];
  /** Created under the root; grants and additions need `--roster`. */
  readonly folders?: readonly SeedFolder[];
  /** Soft-deleted items placed in the organization's Trash container. */
  readonly trash?: SeedTrash;
  /** Peer organizations sharing folders inbound with the owner (`--roster`). */
  readonly externalShares?: readonly SeedExternalShare[];
}
