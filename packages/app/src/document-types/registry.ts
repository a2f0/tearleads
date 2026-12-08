import { APPLIANCE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/appliance/applianceDocumentDefinition";
import { AUDIO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/audio/audioDocumentDefinition";
import { BIRTH_CERTIFICATE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/birth-certificate/birthCertificateDocumentDefinition";
import { BLOOD_PRESSURE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/blood-pressure/bloodPressureDocumentDefinition";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { CONTACT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import { CREDIT_CARD_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/credit-card/creditCardDocumentDefinition";
import { DRIVER_LICENSE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/drivers-license/driverLicenseDocumentDefinition";
import { ENV_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/env-file/envFileDocumentDefinition";
import { EYEGLASS_PRESCRIPTION_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/eyeglass-prescription/eyeglassPrescriptionDocumentDefinition";
import { GENERIC_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/generic-file/genericFileDocumentDefinition";
import { IMAGE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/image/imageDocumentDefinition";
import { INSURANCE_POLICY_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/insurance-policy/insurancePolicyDocumentDefinition";
import { JSON_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { LICENSE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/license/licenseDocumentDefinition";
import { MEDICATION_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/medication/medicationDocumentDefinition";
import { PASSCODE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/passcode/passcodeDocumentDefinition";
import { PASSPORT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/passport/passportDocumentDefinition";
import { PDF_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/pdf/pdfDocumentDefinition";
import {
  APP_DEFAULT_DOCUMENT_KIND,
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS,
} from "@tearleads/app-domain/document-types/projectors";
import { TODO_LIST_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/todo-list/todoListDocumentDefinition";
import { TOOL_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/tool/toolDocumentDefinition";
import type { DocumentTypeAppProps } from "@tearleads/app-domain/document-types/types";
import { VEHICLE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/vehicle/vehicleDocumentDefinition";
import { VIDEO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/video/videoDocumentDefinition";
import { WEIGHT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/weight/weightDocumentDefinition";
import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  getStoredDocumentTypeLabel,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import type { ComponentType } from "react";
import type { ThemedIcon } from "../components/icons/iconGlyph";
import { FileIcon } from "../components/icons/themedIcons";
import { ApplianceDocumentApp } from "./appliance/ApplianceApp";
import { AudioDocumentApp } from "./audio/AudioDocumentApp";
import { BirthCertificateDocumentApp } from "./birth-certificate/BirthCertificateApp";
import { BloodPressureDocumentApp } from "./blood-pressure/BloodPressureApp";
import { CalendarDocumentApp } from "./calendar/CalendarDocumentApp";
import { ContactDocumentApp } from "./contact/ContactDocumentApp";
import { ContactContainerView } from "./container-views/contact/ContactContainerView";
import type { ContainerViewProps } from "./container-views/shared/containerViewTypes";
import { CreditCardDocumentApp } from "./credit-card/CreditCardApp";
import { DefaultLoroDocumentApp } from "./default-loro/DefaultLoroDocumentApp";
import { DriverLicenseDocumentApp } from "./drivers-license/DriverLicenseApp";
import { EnvFileDocumentApp } from "./env-file/EnvFileApp";
import { EyeglassPrescriptionDocumentApp } from "./eyeglass-prescription/EyeglassPrescriptionApp";
import { GenericFileDocumentApp } from "./generic-file/GenericFileDocumentApp";
import { ImageDocumentApp } from "./image/ImageDocumentApp";
import { InsurancePolicyDocumentApp } from "./insurance-policy/InsurancePolicyApp";
import { JsonFileDocumentApp } from "./json-file/JsonFileDocumentApp";
import { LicenseDocumentApp } from "./license/LicenseApp";
import { MedicationDocumentApp } from "./medication/MedicationApp";
import { NoteDocumentApp } from "./note/NoteDocumentApp";
import { PasscodeDocumentApp } from "./passcode/PasscodeApp";
import { PassportDocumentApp } from "./passport/PassportApp";
import { PdfDocumentApp } from "./pdf/PdfDocumentApp";
import type { DocumentPhotoCapability } from "./shared/documentPhotos";
import {
  getDocumentAvatarFallbackIcon,
  getDocumentTypeIconForKind,
} from "./shared/documentTypeIcons";
import { TodoListDocumentApp } from "./todo-list/TodoListApp";
import { ToolDocumentApp } from "./tool/ToolApp";
import { VehicleDocumentApp } from "./vehicle/VehicleApp";
import { VideoDocumentApp } from "./video/VideoDocumentApp";
import { WeightDocumentApp } from "./weight/WeightApp";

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
