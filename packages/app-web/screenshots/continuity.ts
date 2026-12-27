import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Resolve package assets in Node as well as Bun: Playwright runs in Node.
export const seedIdentity = JSON.parse(
  readFileSync(
    require.resolve("@a2f0/continuity/genesis/tearleads/seed.json"),
    "utf8",
  ),
) as { identitySeedPhrase: string };

export interface DocumentExpectation {
  title: string;
  imageCount: number;
  folder?: string;
}

/** What one member adds to a folder file, by roster name. */
export interface FileAdditionExpectation {
  author: string;
  fields?: Readonly<Record<string, string>>;
  rows?: ReadonlyArray<Readonly<Record<string, string>>>;
}

export interface FolderFileExpectation {
  kind: string;
  title: string;
  imageCount: number;
  /** The owner's fields and rows, on a file members add to. */
  fields?: Readonly<Record<string, string>>;
  rows?: ReadonlyArray<Readonly<Record<string, string>>>;
  /** What each member then changes, in order. */
  additions?: readonly FileAdditionExpectation[];
}

/** A folder file the owner started and several members added to. */
export interface SharedRecordExpectation extends FolderFileExpectation {
  /** The folder holding it, which a group can write. */
  folder: string;
  fields: Readonly<Record<string, string>>;
  additions: readonly FileAdditionExpectation[];
}

export interface FolderCalendarExpectation {
  name: string;
  color: string;
  timeZone: string;
  eventTitles: readonly string[];
  authors?: readonly string[];
}

export interface EquipmentExpectation extends DocumentExpectation {
  fields: { make: string; model: string; serialNumber: string };
  /** The photo the item shows as its avatar. */
  avatar: string;
}

export interface VehicleExpectation extends DocumentExpectation {
  hasRegistrationPdf: boolean;
  hasTitlePdf?: boolean;
  fields: {
    year: string;
    make: string;
    model: string;
    vin: string;
    licensePlate: string;
  };
  avatar?: string;
  serviceCount: number;
}

export interface DocumentTypeExpectation {
  kind: string;
  title: string;
  imageCount: number;
  rowCount?: number;
  folderPath?: readonly string[];
  fields: Readonly<Record<string, string>>;
}

export interface PdfExpectation extends DocumentExpectation {
  pageCount: number;
  fields: {
    fileName: string;
    mimeType: string;
    sourceLastModified: string;
    byteLength: string;
    pageCount: string;
  };
}

export interface PasscodeExpectation {
  title: string;
  fields: Readonly<Record<string, string>>;
  attributeCount: number;
}

export interface FolderNoteExpectation {
  title: string;
  /** The note once every member's line is in. */
  text: string;
  /** Roster names of the members who add lines, in order. */
  authors: readonly string[];
  attachmentCount?: number;
  favorite?: boolean;
}

export type FolderGrantExpectation =
  | { group: string; access: string; grantedBy?: string }
  | { user: string; access: string; grantedBy?: string };

export interface FolderExpectation {
  name: string;
  icon?: string;
  favorite?: boolean;
  grants: ReadonlyArray<FolderGrantExpectation>;
  notes: FolderNoteExpectation[];
  files?: FolderFileExpectation[];
  calendars?: FolderCalendarExpectation[];
  linkedDocuments?: readonly string[];
  primaryDocument?: string;
  folders?: readonly FolderExpectation[];
}

export interface FavoritesExpectation {
  folders: readonly string[];
  documents: readonly string[];
}

export interface TrashExpectation {
  notes: readonly string[];
  files: ReadonlyArray<{ kind: string; title: string }>;
}

export interface ExternalShareFolderExpectation {
  name: string;
  icon?: string;
  access: string;
  noteTitles: readonly string[];
  fileTitles: readonly string[];
  calendarNames: readonly string[];
}

export interface ExternalShareExpectation {
  owner: string;
  organizationName: string;
  folders: readonly ExternalShareFolderExpectation[];
}

export interface TrackerExpectation {
  title: string;
  rowCount: number;
  rows: ReadonlyArray<Record<string, string>>;
}

export const seedExpectations = JSON.parse(
  readFileSync(
    require.resolve("@a2f0/continuity/genesis/tearleads/expectations.json"),
    "utf8",
  ),
) as {
  schemaVersion: number;
  organizationName: string;
  owner: { displayName: string; photoCount: number };
  contact: { displayName: string };
  note: { title: string; bodyLine: string };
  driversLicense: DocumentExpectation;
  driversLicenses: DocumentExpectation[];
  passport: DocumentExpectation;
  passports: DocumentExpectation[];
  birthCertificate: DocumentExpectation;
  creditCard: DocumentExpectation;
  photos: DocumentExpectation[];
  pdfs: PdfExpectation[];
  tools: EquipmentExpectation[];
  appliances: EquipmentExpectation[];
  vehicles: VehicleExpectation[];
  weight: TrackerExpectation;
  bloodPressure: TrackerExpectation;
  /** Each group's name and its members' roster names (`firstName lastName`). */
  groups: ReadonlyArray<{ name: string; members: readonly string[] }>;
  /** Roster names of organization co-admins alongside the owner. */
  admins?: readonly string[];
  passcodes: PasscodeExpectation[];
  folders: readonly FolderExpectation[];
  favorites: FavoritesExpectation;
  trash: TrashExpectation;
  externalShares: readonly ExternalShareExpectation[];
  insurancePolicies: DocumentTypeExpectation[];
  licenses: DocumentTypeExpectation[];
  eyeglassPrescriptions: DocumentTypeExpectation[];
  medications: DocumentTypeExpectation[];
  todoLists: DocumentTypeExpectation[];
  envFiles: DocumentTypeExpectation[];
  jsonFiles: DocumentTypeExpectation[];
  audio: DocumentTypeExpectation[];
  videos: DocumentTypeExpectation[];
  genericFiles: DocumentTypeExpectation[];
};

// These positional IDs are the website gallery's explicit fixture contract.
const galleryTitles = {
  photos: [
    "Sunday dinner at Mom's.jpg",
    "Waterfront walk with Pepper.jpg",
    "Porch afternoon at Mom and Dad's.jpg",
  ],
  tools: ["Drill Alderforge AF-D18", "Circular Saw Alderforge AF-CS165"],
  appliances: [
    "Washing Machine Hearthmere HM-W8",
    "Refrigerator Hearthmere HM-R320",
  ],
};
const galleryMatches = Object.entries(galleryTitles).every(([kind, titles]) => {
  const items = seedExpectations[kind as keyof typeof galleryTitles];
  return (
    items.length === titles.length &&
    items.every((item, index) => item.title === titles[index])
  );
});

// The authorship and history captures need a folder note that members of a
// writing group add to, and a record, a tracker, and a to-do list that
// several of them add fields and rows to; the calendar capture needs a shared
// calendar with events, the album capture needs a folder holding multiple
// photos, and the passcode capture needs one with extra attributes.
const writableFolders = seedExpectations.folders.filter(({ grants }) =>
  grants.some(({ access }) => access === "write"),
);
const sharedNote = writableFolders
  .flatMap(({ notes }) => notes)
  .find(({ authors }) => authors.length >= 2);

function findSharedRecord(kind: string): SharedRecordExpectation | undefined {
  for (const { name: folder, files } of writableFolders) {
    for (const file of files ?? []) {
      const { additions, fields } = file;
      if (
        file.kind === kind &&
        fields &&
        additions &&
        new Set(additions.map(({ author }) => author)).size >= 2
      ) {
        return { ...file, additions, fields, folder };
      }
    }
  }
  return undefined;
}

const foundRecords = {
  policy: findSharedRecord("insurance_policy"),
  tracker: findSharedRecord("blood_pressure"),
  todoList: findSharedRecord("todo_list"),
};
const foundCalendar = seedExpectations.folders
  .flatMap(({ calendars }) => calendars ?? [])
  .find(({ eventTitles }) => eventTitles.length >= 5);
const photoAlbum = seedExpectations.folders.find(
  ({ files }) =>
    (files?.filter(({ kind }) => kind === "image").length ?? 0) > 1,
);
const hasNestedFolders = seedExpectations.folders.some(
  (folder) => (folder.folders?.length ?? 0) > 0,
);

function findPrimaryDocumentFolder(
  folders: readonly FolderExpectation[],
  parentPath: readonly string[] = [],
): {
  readonly path: readonly string[];
  readonly folder: FolderExpectation;
} | null {
  for (const folder of folders) {
    const path = [...parentPath, folder.name];
    if (folder.primaryDocument) {
      return { folder, path };
    }
    const nested = findPrimaryDocumentFolder(folder.folders ?? [], path);
    if (nested) return nested;
  }
  return null;
}

const foundPrimaryDocumentFolder = findPrimaryDocumentFolder(
  seedExpectations.folders,
);

function collectAllGrants(
  folders: readonly FolderExpectation[],
): FolderGrantExpectation[] {
  return folders.flatMap((folder) => [
    ...folder.grants,
    ...collectAllGrants(folder.folders ?? []),
  ]);
}

const allFolderGrants = collectAllGrants(seedExpectations.folders);
const directUserGrants = allFolderGrants.filter(
  (grant): grant is Extract<FolderGrantExpectation, { user: string }> =>
    "user" in grant,
);
const delegatedGrants = allFolderGrants.filter((grant) =>
  Boolean(grant.grantedBy),
);

if (
  seedExpectations.schemaVersion !== 10 ||
  !seedExpectations.organizationName ||
  !seedExpectations.owner?.displayName ||
  seedExpectations.owner.photoCount === 0 ||
  (seedExpectations.admins?.length ?? 0) === 0 ||
  directUserGrants.length < 2 ||
  delegatedGrants.length < 2 ||
  seedExpectations.favorites.folders.length === 0 ||
  seedExpectations.favorites.documents.length === 0 ||
  seedExpectations.trash.notes.length === 0 ||
  seedExpectations.trash.files.length === 0 ||
  seedExpectations.externalShares.length === 0 ||
  !seedExpectations.externalShares.every((share) => share.folders.length > 0) ||
  !foundPrimaryDocumentFolder ||
  !seedExpectations.folders.some(({ icon }) => Boolean(icon)) ||
  seedExpectations.driversLicenses.length === 0 ||
  seedExpectations.passports.length === 0 ||
  !seedExpectations.groups.some((group) => group.members.length > 0) ||
  !galleryMatches ||
  !sharedNote ||
  !foundRecords.policy ||
  !foundRecords.tracker ||
  !foundRecords.todoList ||
  !foundCalendar ||
  !photoAlbum ||
  !hasNestedFolders ||
  !seedExpectations.passcodes.some(
    ({ attributeCount }) => attributeCount > 0,
  ) ||
  ![...seedExpectations.tools, ...seedExpectations.appliances].every(
    ({ avatar }) => avatar,
  ) ||
  !seedExpectations.vehicles.some(
    ({ avatar, hasRegistrationPdf, hasTitlePdf, serviceCount }) =>
      Boolean(avatar) &&
      hasRegistrationPdf &&
      Boolean(hasTitlePdf) &&
      serviceCount > 0,
  ) ||
  !seedExpectations.pdfs.some(({ folder }) => !folder) ||
  !seedExpectations.pdfs.some(({ folder }) => Boolean(folder)) ||
  seedExpectations.insurancePolicies.length === 0 ||
  seedExpectations.licenses.length === 0 ||
  seedExpectations.eyeglassPrescriptions.length === 0 ||
  seedExpectations.medications.length === 0 ||
  seedExpectations.todoLists.length < 2 ||
  seedExpectations.envFiles.length === 0 ||
  seedExpectations.jsonFiles.length === 0 ||
  seedExpectations.audio.length === 0 ||
  seedExpectations.videos.length === 0 ||
  seedExpectations.genericFiles.length === 0 ||
  seedExpectations.weight.rowCount < 2 ||
  seedExpectations.bloodPressure.rowCount < 2
) {
  throw new Error(
    "Continuity does not provide the required screenshot coverage.",
  );
}

export const sharedCalendar: FolderCalendarExpectation = foundCalendar;

/** The nested folder backed by a primary contact document (`Family/Health/Mom`). */
export const contactContainerFolder: {
  readonly path: readonly string[];
  readonly folder: FolderExpectation;
} = foundPrimaryDocumentFolder;

/** The shared record of each structure members add to: fields, then rows. */
export const sharedRecords: {
  policy: SharedRecordExpectation;
  tracker: SharedRecordExpectation;
  todoList: SharedRecordExpectation;
} = {
  policy: foundRecords.policy,
  tracker: foundRecords.tracker,
  todoList: foundRecords.todoList,
};
