import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { DocumentAttachmentSlot } from "../shared/documentAttachmentUtils";
import {
  type DocumentPhotoSlotCapability,
  photoCollectionSlot,
} from "../shared/documentPhotos";
import type { AppDocumentProjectorDefinition } from "../types";

export const VEHICLE_DOCUMENT_KIND = "vehicle" satisfies StoredDocumentKind;

export const VEHICLE_FIELDS = [
  { key: "year", label: "Year", inputMode: "numeric", placeholder: "2021" },
  { key: "make", label: "Make", placeholder: "Toyota" },
  { key: "model", label: "Model", placeholder: "RAV4" },
  { key: "vin", label: "VIN" },
  { key: "licensePlate", label: "License Plate" },
  { key: "registrationRegion", label: "Registered In", placeholder: "CA" },
  {
    key: "expirationDate",
    label: "Registration Expiration",
    type: "date",
  },
  { key: "purchaseDate", label: "Purchase Date", type: "date" },
  {
    key: "purchasePrice",
    label: "Purchase Price",
    inputMode: "decimal",
    placeholder: "24500.00",
  },
  { key: "purchaseCurrency", label: "Purchase Currency", placeholder: "USD" },
  { key: "seller", label: "Seller" },
] as const satisfies ReadonlyArray<{
  inputMode?: "decimal" | "numeric";
  key: string;
  label: string;
  placeholder?: string;
  type?: "date";
}>;

type VehicleFieldKey = (typeof VEHICLE_FIELDS)[number]["key"];
export type VehicleDocumentFields = Record<VehicleFieldKey, string>;

export function readVehicleFieldValues(
  source: Readonly<Record<string, unknown>>,
): VehicleDocumentFields {
  return readProjectedFieldsWithRust(
    VEHICLE_DOCUMENT_KIND,
    source,
    (get) => ({
      expirationDate: get("expirationDate"),
      licensePlate: get("licensePlate"),
      make: get("make"),
      model: get("model"),
      purchaseCurrency: get("purchaseCurrency"),
      purchaseDate: get("purchaseDate"),
      purchasePrice: get("purchasePrice"),
      registrationRegion: get("registrationRegion"),
      seller: get("seller"),
      vin: get("vin"),
      year: get("year"),
    }),
    { stripAvatarPhotoField: true },
  ).fields;
}

const untitledTitle = "Untitled vehicle";

const VEHICLE_PHOTOS: DocumentPhotoSlotCapability = {
  slotId: "vehicle-photos",
};

export const VEHICLE_SLOTS: ReadonlyArray<DocumentAttachmentSlot> = [
  photoCollectionSlot(VEHICLE_PHOTOS.slotId),
  { accept: "image-or-pdf", label: "Title", slotId: "title" },
  { accept: "image-or-pdf", label: "Registration", slotId: "registration" },
];

export const vehicleDocumentProjectorDefinition = {
  createLabel: "Vehicle",
  extractCalendarItems: extractDocumentCalendarWithRust,
  kind: VEHICLE_DOCUMENT_KIND,
  label: "vehicle",
  photos: VEHICLE_PHOTOS,
  project: projectDocumentWithRust,
  searchAliases: ["vehicles"],
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
