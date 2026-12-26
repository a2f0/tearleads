import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { applianceDocumentProjectorDefinition } from "../appliance/applianceDocumentDefinition";
import { BIRTH_CERTIFICATE_ATTACHMENT_SLOTS } from "../birth-certificate/birthCertificateDocument";
import { addDaysIso, localTodayIso } from "../calendar/calendarRecurrence";
import { CONTACT_PHOTOS } from "../contact/contactDocumentDefinition";
import { CREDIT_CARD_ATTACHMENT_SLOTS } from "../credit-card/creditCardDocument";
import { DRIVER_LICENSE_ATTACHMENT_SLOTS } from "../drivers-license/driverLicenseDocument";
import { INSURANCE_POLICY_SLOTS } from "../insurance-policy/insurancePolicyDocumentDefinition";
import { LICENSE_SLOTS } from "../license/licenseDocumentDefinition";
import { MEDICATION_SLOTS } from "../medication/medicationDocumentDefinition";
import { PASSPORT_ATTACHMENT_SLOTS } from "../passport/passportDocument";
import type { DocumentAttachmentSlot } from "../shared/documentAttachmentUtils";
import { toolDocumentProjectorDefinition } from "../tool/toolDocumentDefinition";
import { VEHICLE_SLOTS } from "../vehicle/vehicleDocumentDefinition";
import { seedTrackerRow } from "./seedTrackerRows";
import type {
  SeedAttachment,
  SeedContact,
  SeedFile,
  SeedSpec,
} from "./seedTypes";

const seedPortraitSlotId = `${CONTACT_PHOTOS.slotId}:portrait`;
const TRACKER_KINDS: ReadonlySet<StoredDocumentKind> = new Set([
  "weight",
  "blood_pressure",
]);

const SLOTS: Partial<
  Record<StoredDocumentKind, readonly DocumentAttachmentSlot[]>
> = {
  drivers_license: DRIVER_LICENSE_ATTACHMENT_SLOTS,
  passport: PASSPORT_ATTACHMENT_SLOTS,
  birth_certificate: BIRTH_CERTIFICATE_ATTACHMENT_SLOTS,
  credit_card: CREDIT_CARD_ATTACHMENT_SLOTS,
  tool: toolDocumentProjectorDefinition.slots,
  appliance: applianceDocumentProjectorDefinition.slots,
  vehicle: VEHICLE_SLOTS,
  insurance_policy: INSURANCE_POLICY_SLOTS,
  license: LICENSE_SLOTS,
  medication: MEDICATION_SLOTS,
};

function resolveSeedSlot(
  file: SeedFile,
  slot: string,
  used: Set<string>,
): DocumentAttachmentSlot {
  const slots = SLOTS[file.kind] ?? [];
  // Only these exact aliases are part of the Continuity contract.
  const resolved =
    file.kind === "drivers_license" && (slot === "front" || slot === "back")
      ? DRIVER_LICENSE_ATTACHMENT_SLOTS[slot === "front" ? 0 : 1]?.slotId
      : slot;
  const definition = slots.find((candidate) => candidate.slotId === resolved);
  if (!definition || (used.has(definition.slotId) && !definition.multiple)) {
    throw new Error(
      `Unknown or duplicate ${file.kind} attachment slot: ${slot}`,
    );
  }
  used.add(definition.slotId);
  return definition;
}

export interface SeedDocument {
  /** Optional symbolic ID from Continuity v9 for linking and primary docs. */
  id?: string | undefined;
  key: string;
  kind: StoredDocumentKind;
  text?: string;
  fields?: Readonly<Record<string, string>> | undefined;
  rows?: readonly Readonly<Record<string, string>>[] | undefined;
  attachments: readonly (SeedAttachment & { multiple?: boolean | undefined })[];
  favorite?: true | undefined;
  /**
   * Present when concrete row dates are resolved relative to the seed date:
   * `seedTagBasis` hashes the date-independent schedule, and `rowKeys` names
   * the ISO-date row fields that vary across seed days.
   */
  relativeDates?:
    | {
        readonly seedTagBasis: unknown;
        readonly rowKeys: readonly string[];
      }
    | undefined;
}

function normalizeTodoRow(
  row: Readonly<Record<string, string>>,
  referenceDate: string,
): Readonly<Record<string, string>> {
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(row)) {
    if (key === "id") continue;
    if (key === "parentRef") {
      entries.push(["parentId", value]);
      continue;
    }
    if (key === "assigneeContact") {
      entries.push(["assignee", value]);
      continue;
    }
    if (key === "dueOffsetDays") {
      const days = Number(value);
      if (Number.isInteger(days)) {
        entries.push(["dueDate", addDaysIso(referenceDate, days)]);
      }
      continue;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/** A file's rows as written: tracker readings store wall clock; to-do rows resolve relative due dates. */
export function seedFileRows(
  kind: StoredDocumentKind,
  rows: SeedFile["rows"],
  referenceDate: string = localTodayIso(new Date()),
): SeedFile["rows"] {
  if (TRACKER_KINDS.has(kind)) return rows?.map(seedTrackerRow);
  if (kind === "todo_list") {
    return rows?.map((row) => normalizeTodoRow(row, referenceDate));
  }
  return rows;
}

export function seedFileDocument(
  file: SeedFile,
  key: string,
  referenceDate: string = localTodayIso(new Date()),
): SeedDocument {
  const used = new Set<string>();
  const hasRelativeDue =
    file.kind === "todo_list" &&
    (file.rows ?? []).some(({ dueOffsetDays }) => dueOffsetDays !== undefined);
  const attachments = file.attachments.map((attachment) => {
    if (attachment.slot) {
      const definition = resolveSeedSlot(file, attachment.slot, used);
      return {
        ...attachment,
        slot: definition.slotId,
        multiple: definition.multiple,
      };
    }
    if (SLOTS[file.kind])
      throw new Error(`Missing ${file.kind} attachment slot`);
    return attachment;
  });
  return {
    ...(file.id ? { id: file.id } : {}),
    key,
    kind: file.kind,
    ...(file.text !== undefined ? { text: file.text } : {}),
    fields: file.fields,
    rows: seedFileRows(file.kind, file.rows, referenceDate),
    attachments,
    ...(file.favorite ? { favorite: true as const } : {}),
    ...(hasRelativeDue
      ? {
          relativeDates: {
            rowKeys: ["dueDate"],
            seedTagBasis: {
              attachments,
              fields: file.fields,
              key,
              kind: file.kind,
              rows: file.rows,
            },
          },
        }
      : {}),
  };
}

function seedContactDocument(
  contact: SeedContact,
  key: string,
  extraFields?: Readonly<Record<string, string>>,
): SeedDocument {
  const fields: Record<string, string> = {
    ...contact.fields,
    ...extraFields,
    ...(contact.avatar ? { avatarPhotoSlotId: seedPortraitSlotId } : {}),
  };
  const attachments: (SeedAttachment & { multiple?: boolean | undefined })[] = [
    ...(contact.avatar
      ? [{ ...contact.avatar, slot: seedPortraitSlotId }]
      : []),
    ...(contact.photos ?? []).map((photo) => ({
      ...photo,
      slot: CONTACT_PHOTOS.slotId,
      multiple: true,
    })),
  ];
  return {
    id: contact.id,
    key,
    kind: "contact",
    fields,
    ...(contact.rows ? { rows: contact.rows } : {}),
    attachments,
  };
}

export function continuityDocuments(
  spec: SeedSpec,
  referenceDate: string = localTodayIso(new Date()),
): SeedDocument[] {
  return [
    ...(spec.contacts ?? []).map((contact, index) =>
      seedContactDocument(contact, `contact/${index}`),
    ),
    ...(spec.notes ?? []).map((note, index) => ({
      ...(note.id ? { id: note.id } : {}),
      key: `note/${index}`,
      kind: "note" as const,
      text: note.text,
      attachments: note.attachments ?? [],
      ...(note.favorite ? { favorite: true as const } : {}),
    })),
    ...(spec.files ?? []).map((file, index) =>
      seedFileDocument(file, `file/${index}`, referenceDate),
    ),
  ];
}

export function ownerSeedDocument(spec: SeedSpec): SeedDocument | null {
  if (!spec.owner) return null;
  return seedContactDocument(spec.owner, "owner", { isSelf: "1" });
}
