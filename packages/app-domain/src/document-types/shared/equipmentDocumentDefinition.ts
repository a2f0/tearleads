import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
  readStringFieldValues,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";
import type { DocumentAttachmentSlot } from "./documentAttachmentUtils";
import type { DocumentFieldOption } from "./documentFieldOptions";
import {
  type DocumentPhotoSlotCapability,
  photoCollectionSlot,
} from "./documentPhotos";

/**
 * The fields every owned-equipment document (tool, appliance) records. The
 * type is one of the kind's hard-coded picker options, stored by its stable
 * value (e.g. "leaf_blower") rather than its display label so the label can be
 * reworded without touching stored documents.
 */
export type EquipmentDocumentFields = {
  equipmentType: string;
  make: string;
  model: string;
  purchaseDate: string;
  serialNumber: string;
  warrantyExpirationDate: string;
};

export interface EquipmentDocumentTypeDefinition
  extends AppDocumentProjectorDefinition {
  readonly photos: DocumentPhotoSlotCapability;
  readonly slots: readonly DocumentAttachmentSlot[];
  readonly label: string;
  readonly typeOptions: ReadonlyArray<DocumentFieldOption>;
  readonly untitledTitle: string;
}

const EQUIPMENT_PHOTO_SLOT_ID = "equipment-photos";
const EQUIPMENT_RECEIPT_IMAGE_SLOT_ID = "receipt-image";

function mapEquipmentFields(
  get: (key: string) => string,
): EquipmentDocumentFields {
  return {
    equipmentType: get("equipmentType"),
    make: get("make"),
    model: get("model"),
    purchaseDate: get("purchaseDate"),
    serialNumber: get("serialNumber"),
    warrantyExpirationDate: get("warrantyExpirationDate"),
  };
}

export function readEquipmentFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
  kind: "tool" | "appliance" = "tool",
): ValidatedDocumentFields<EquipmentDocumentFields> {
  return readProjectedFieldsWithRust(kind, source, mapEquipmentFields, {
    stripAvatarPhotoField: true,
  });
}

export function readEquipmentFields(
  fields: Readonly<Record<string, unknown>>,
): EquipmentDocumentFields {
  return readStringFieldValues(fields, mapEquipmentFields);
}

interface EquipmentDocumentTypeConfig {
  createLabel: string;
  kind: StoredDocumentKind;
  label: string;
  searchAliases?: ReadonlyArray<string> | undefined;
  typeOptions: ReadonlyArray<DocumentFieldOption>;
  untitledTitle: string;
}

export function createEquipmentDocumentType(
  config: EquipmentDocumentTypeConfig,
): EquipmentDocumentTypeDefinition {
  // Every equipment kind keeps a photo gallery whose chosen photo is its
  // avatar; the fallback icon glyph is bound in `registry.ts`.
  const photos: DocumentPhotoSlotCapability = {
    slotId: EQUIPMENT_PHOTO_SLOT_ID,
  };
  return {
    ...config,
    extractCalendarItems: extractDocumentCalendarWithRust,
    photos,
    project: projectDocumentWithRust,
    slots: [
      photoCollectionSlot(photos.slotId),
      { label: "Receipt", slotId: EQUIPMENT_RECEIPT_IMAGE_SLOT_ID },
    ],
  };
}
