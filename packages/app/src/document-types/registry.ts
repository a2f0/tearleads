import {
  getStoredDocumentTypeLabel,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import type { ComponentType } from "react";
import type { ThemedIcon } from "../components/icons/iconGlyph";
import { FileIcon } from "../components/icons/themedIcons";
import { getRustDocumentProjectorClient } from "../utils/rustViewModels";
import { ApplianceDocumentApp } from "./appliance/ApplianceApp";
import { APPLIANCE_DOCUMENT_KIND } from "./appliance/applianceDocumentDefinition";
import { AudioDocumentApp } from "./audio/AudioDocumentApp";
import { AUDIO_DOCUMENT_KIND } from "./audio/audioDocumentDefinition";
import { BirthCertificateDocumentApp } from "./birth-certificate/BirthCertificateApp";
import { BIRTH_CERTIFICATE_DOCUMENT_KIND } from "./birth-certificate/birthCertificateDocumentDefinition";
import { BloodPressureDocumentApp } from "./blood-pressure/BloodPressureApp";
import { BLOOD_PRESSURE_DOCUMENT_KIND } from "./blood-pressure/bloodPressureDocumentDefinition";
import { CalendarDocumentApp } from "./calendar/CalendarDocumentApp";
import { CALENDAR_DOCUMENT_KIND } from "./calendar/calendarDocumentDefinition";
import { ContactDocumentApp } from "./contact/ContactDocumentApp";
import { CONTACT_DOCUMENT_KIND } from "./contact/contactDocumentDefinition";
import { ContactContainerView } from "./container-views/contact/ContactContainerView";
import type { ContainerViewProps } from "./container-views/shared/containerViewTypes";
import { CreditCardDocumentApp } from "./credit-card/CreditCardApp";
import { CREDIT_CARD_DOCUMENT_KIND } from "./credit-card/creditCardDocumentDefinition";
import { DefaultLoroDocumentApp } from "./default-loro/DefaultLoroDocumentApp";
import { DriverLicenseDocumentApp } from "./drivers-license/DriverLicenseApp";
import { DRIVER_LICENSE_DOCUMENT_KIND } from "./drivers-license/driverLicenseDocumentDefinition";
import { EnvFileDocumentApp } from "./env-file/EnvFileApp";
import { ENV_FILE_DOCUMENT_KIND } from "./env-file/envFileDocumentDefinition";
import { EyeglassPrescriptionDocumentApp } from "./eyeglass-prescription/EyeglassPrescriptionApp";
import { EYEGLASS_PRESCRIPTION_DOCUMENT_KIND } from "./eyeglass-prescription/eyeglassPrescriptionDocumentDefinition";
import { GenericFileDocumentApp } from "./generic-file/GenericFileDocumentApp";
import { GENERIC_FILE_DOCUMENT_KIND } from "./generic-file/genericFileDocumentDefinition";
import { ImageDocumentApp } from "./image/ImageDocumentApp";
import { IMAGE_DOCUMENT_KIND } from "./image/imageDocumentDefinition";
import { InsurancePolicyDocumentApp } from "./insurance-policy/InsurancePolicyApp";
import { INSURANCE_POLICY_DOCUMENT_KIND } from "./insurance-policy/insurancePolicyDocumentDefinition";
import { JsonFileDocumentApp } from "./json-file/JsonFileDocumentApp";
import { JSON_FILE_DOCUMENT_KIND } from "./json-file/jsonFileDocumentDefinition";
import { LicenseDocumentApp } from "./license/LicenseApp";
import { LICENSE_DOCUMENT_KIND } from "./license/licenseDocumentDefinition";
import { MedicationDocumentApp } from "./medication/MedicationApp";
import { MEDICATION_DOCUMENT_KIND } from "./medication/medicationDocumentDefinition";
import { NoteDocumentApp } from "./note/NoteDocumentApp";
import { PasscodeDocumentApp } from "./passcode/PasscodeApp";
import { PASSCODE_DOCUMENT_KIND } from "./passcode/passcodeDocumentDefinition";
import { PassportDocumentApp } from "./passport/PassportApp";
import { PASSPORT_DOCUMENT_KIND } from "./passport/passportDocumentDefinition";
import { PdfDocumentApp } from "./pdf/PdfDocumentApp";
import { PDF_DOCUMENT_KIND } from "./pdf/pdfDocumentDefinition";
import {
  APP_DEFAULT_DOCUMENT_KIND,
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS,
} from "./projectors";
import type { DocumentPhotoCapability } from "./shared/documentPhotos";
import {
  getDocumentAvatarFallbackIcon,
  getDocumentTypeIconForKind,
} from "./shared/documentTypeIcons";
import { TodoListDocumentApp } from "./todo-list/TodoListApp";
import { TODO_LIST_DOCUMENT_KIND } from "./todo-list/todoListDocumentDefinition";
import { ToolDocumentApp } from "./tool/ToolApp";
import { TOOL_DOCUMENT_KIND } from "./tool/toolDocumentDefinition";
import type { DocumentTypeAppProps } from "./types";
import { VehicleDocumentApp } from "./vehicle/VehicleApp";
import { VEHICLE_DOCUMENT_KIND } from "./vehicle/vehicleDocumentDefinition";
import { VideoDocumentApp } from "./video/VideoDocumentApp";
import { VIDEO_DOCUMENT_KIND } from "./video/videoDocumentDefinition";
import { WeightDocumentApp } from "./weight/WeightApp";
import { WEIGHT_DOCUMENT_KIND } from "./weight/weightDocumentDefinition";

interface DocumentTypeDefinition {
  App: ComponentType<DocumentTypeAppProps>;
  /** Optional specialized container view; other kinds get the default notes view. */
  ContainerView?: ComponentType<ContainerViewProps> | undefined;
  createIcon: ThemedIcon;
  createLabel: string;
  kind: StoredDocumentKind;
  photos?: DocumentPhotoCapability | undefined;
}

const documentTypeAppsByKind = new Map<
  StoredDocumentKind,
  ComponentType<DocumentTypeAppProps>
>([
  [APP_DEFAULT_DOCUMENT_KIND, NoteDocumentApp],
  [CONTACT_DOCUMENT_KIND, ContactDocumentApp],
  [DRIVER_LICENSE_DOCUMENT_KIND, DriverLicenseDocumentApp],
  [CREDIT_CARD_DOCUMENT_KIND, CreditCardDocumentApp],
  [PASSPORT_DOCUMENT_KIND, PassportDocumentApp],
  [BIRTH_CERTIFICATE_DOCUMENT_KIND, BirthCertificateDocumentApp],
  [INSURANCE_POLICY_DOCUMENT_KIND, InsurancePolicyDocumentApp],
  [LICENSE_DOCUMENT_KIND, LicenseDocumentApp],
  [ENV_FILE_DOCUMENT_KIND, EnvFileDocumentApp],
  [PASSCODE_DOCUMENT_KIND, PasscodeDocumentApp],
  [BLOOD_PRESSURE_DOCUMENT_KIND, BloodPressureDocumentApp],
  [EYEGLASS_PRESCRIPTION_DOCUMENT_KIND, EyeglassPrescriptionDocumentApp],
  [MEDICATION_DOCUMENT_KIND, MedicationDocumentApp],
  [WEIGHT_DOCUMENT_KIND, WeightDocumentApp],
  [TODO_LIST_DOCUMENT_KIND, TodoListDocumentApp],
  [CALENDAR_DOCUMENT_KIND, CalendarDocumentApp],
  [TOOL_DOCUMENT_KIND, ToolDocumentApp],
  [APPLIANCE_DOCUMENT_KIND, ApplianceDocumentApp],
  [VEHICLE_DOCUMENT_KIND, VehicleDocumentApp],
  [JSON_FILE_DOCUMENT_KIND, JsonFileDocumentApp],
  [IMAGE_DOCUMENT_KIND, ImageDocumentApp],
  [AUDIO_DOCUMENT_KIND, AudioDocumentApp],
  [VIDEO_DOCUMENT_KIND, VideoDocumentApp],
  [PDF_DOCUMENT_KIND, PdfDocumentApp],
  [GENERIC_FILE_DOCUMENT_KIND, GenericFileDocumentApp],
]);

const containerViewsByKind = new Map<
  StoredDocumentKind,
  ComponentType<ContainerViewProps>
>([[CONTACT_DOCUMENT_KIND, ContactContainerView]]);

export const DOCUMENT_TYPE_DEFINITIONS: ReadonlyArray<DocumentTypeDefinition> =
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.map((definition) => {
    const App = documentTypeAppsByKind.get(definition.kind);
    if (App === undefined) {
      throw new Error(
        `Document type ${definition.kind} is missing a React app registration.`,
      );
    }
    const createIcon = getDocumentTypeIconForKind(definition.kind);
    const photos: DocumentPhotoCapability | undefined = definition.photos
      ? {
          avatarFallbackIcon: getDocumentAvatarFallbackIcon(definition.kind),
          slotId: definition.photos.slotId,
        }
      : undefined;

    return {
      App,
      ContainerView: containerViewsByKind.get(definition.kind),
      createIcon,
      createLabel: definition.createLabel,
      kind: definition.kind,
      photos,
    };
  });

// Upload-only kinds cannot be created empty from the "New Document" picker;
// kept static here so module evaluation never touches async WASM, and locked
// in sync with Rust `classifyDocumentKind` by `registryParity.test.ts`.
const UPLOAD_ONLY_DOCUMENT_KINDS = new Set<StoredDocumentKind>([
  IMAGE_DOCUMENT_KIND,
  AUDIO_DOCUMENT_KIND,
  VIDEO_DOCUMENT_KIND,
  PDF_DOCUMENT_KIND,
  GENERIC_FILE_DOCUMENT_KIND,
  JSON_FILE_DOCUMENT_KIND,
]);

// Cache per-kind classification results from Rust so row rendering avoids
// repeated protobuf round-trips and module evaluation never touches WASM.
const fileBackedKindCache = new Map<StoredDocumentKind, boolean>();

export function isFileBackedDocumentKind(
  kind: StoredDocumentKind | null,
): boolean {
  if (kind === null) return false;
  const cached = fileBackedKindCache.get(kind);
  if (cached !== undefined) {
    return cached;
  }
  const isFileBacked = getRustDocumentProjectorClient().classifyDocumentKind({
    kind,
  }).isFileBacked;
  fileBackedKindCache.set(kind, isFileBacked);
  return isFileBacked;
}

export const CREATABLE_DOCUMENT_TYPE_DEFINITIONS: ReadonlyArray<DocumentTypeDefinition> =
  DOCUMENT_TYPE_DEFINITIONS.filter(
    (definition) => !UPLOAD_ONLY_DOCUMENT_KINDS.has(definition.kind),
  );

const documentTypeDefinitionByKind = new Map(
  DOCUMENT_TYPE_DEFINITIONS.map((definition) => [definition.kind, definition]),
);

function formatFallbackCreateLabel(kind: StoredDocumentKind): string {
  const label =
    getStoredDocumentTypeLabel(kind, APP_DOCUMENT_PROJECTOR_DEFINITIONS) ||
    kind;
  return `${label.slice(0, 1).toUpperCase()}${label.slice(1)}`;
}

function createFallbackDocumentTypeDefinition(
  kind: StoredDocumentKind,
): DocumentTypeDefinition {
  return {
    App: DefaultLoroDocumentApp,
    createIcon: FileIcon,
    createLabel: formatFallbackCreateLabel(kind),
    kind,
  };
}

export function getDocumentTypeDefinition(
  kind: StoredDocumentKind,
): DocumentTypeDefinition {
  const definition = documentTypeDefinitionByKind.get(kind);
  if (definition) {
    return definition;
  }

  return createFallbackDocumentTypeDefinition(kind);
}

/**
 * The photo gallery a document kind keeps, whose chosen photo is the
 * document's avatar. Undefined for kinds without one, which list with their
 * kind's icon instead.
 */
export function getDocumentPhotoCapability(
  kind: StoredDocumentKind,
): DocumentPhotoCapability | undefined {
  return documentTypeDefinitionByKind.get(kind)?.photos;
}

// The icon representing a document kind, shared by the "New Document" picker
// and the explorer item list. Falls back to a generic file icon for kinds
// without a registered definition so callers never have to guard.
export function getDocumentTypeIcon(kind: StoredDocumentKind): ThemedIcon {
  return getDocumentTypeDefinition(kind).createIcon;
}
