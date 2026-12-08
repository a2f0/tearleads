import type { StoredDocumentKind } from "@tearleads/client-sdk";
import type { IconGlyph, ThemedIcon } from "../../components/icons/iconGlyph";
import {
  AddressBookIcon,
  BookOpenUserIcon,
  BracketsCurlyIcon,
  CalendarIcon,
  CarIcon,
  CarrotIcon,
  CertificateIcon,
  CreditCardIcon,
  EyeglassesIcon,
  FileAudioIcon,
  FileCodeIcon,
  FileIcon,
  FilePdfIcon,
  FileVideoIcon,
  HeartbeatIcon,
  IdentificationCardIcon,
  ImageIcon,
  KeyIcon,
  ListChecksIcon,
  NoteIcon,
  PillIcon,
  SealCheckIcon,
  ShieldCheckIcon,
  UserIcon,
  WashingMachineIcon,
  WrenchIcon,
} from "../../components/icons/themedIcons";
import { APPLIANCE_DOCUMENT_KIND } from "../appliance/applianceDocumentDefinition";
import { AUDIO_DOCUMENT_KIND } from "../audio/audioDocumentDefinition";
import { BIRTH_CERTIFICATE_DOCUMENT_KIND } from "../birth-certificate/birthCertificateDocumentDefinition";
import { BLOOD_PRESSURE_DOCUMENT_KIND } from "../blood-pressure/bloodPressureDocumentDefinition";
import { CALENDAR_DOCUMENT_KIND } from "../calendar/calendarDocumentDefinition";
import { CONTACT_DOCUMENT_KIND } from "../contact/contactDocumentDefinition";
import { CREDIT_CARD_DOCUMENT_KIND } from "../credit-card/creditCardDocumentDefinition";
import { DRIVER_LICENSE_DOCUMENT_KIND } from "../drivers-license/driverLicenseDocumentDefinition";
import { ENV_FILE_DOCUMENT_KIND } from "../env-file/envFileDocumentDefinition";
import { EYEGLASS_PRESCRIPTION_DOCUMENT_KIND } from "../eyeglass-prescription/eyeglassPrescriptionDocumentDefinition";
import { GENERIC_FILE_DOCUMENT_KIND } from "../generic-file/genericFileDocumentDefinition";
import { IMAGE_DOCUMENT_KIND } from "../image/imageDocumentDefinition";
import { INSURANCE_POLICY_DOCUMENT_KIND } from "../insurance-policy/insurancePolicyDocumentDefinition";
import { JSON_FILE_DOCUMENT_KIND } from "../json-file/jsonFileDocumentDefinition";
import { LICENSE_DOCUMENT_KIND } from "../license/licenseDocumentDefinition";
import { MEDICATION_DOCUMENT_KIND } from "../medication/medicationDocumentDefinition";
import { PASSCODE_DOCUMENT_KIND } from "../passcode/passcodeDocumentDefinition";
import { PASSPORT_DOCUMENT_KIND } from "../passport/passportDocumentDefinition";
import { PDF_DOCUMENT_KIND } from "../pdf/pdfDocumentDefinition";
import { APP_DEFAULT_DOCUMENT_KIND } from "../projectors";
import { TODO_LIST_DOCUMENT_KIND } from "../todo-list/todoListDocumentDefinition";
import { TOOL_DOCUMENT_KIND } from "../tool/toolDocumentDefinition";
import { VEHICLE_DOCUMENT_KIND } from "../vehicle/vehicleDocumentDefinition";
import { VIDEO_DOCUMENT_KIND } from "../video/videoDocumentDefinition";
import { WEIGHT_DOCUMENT_KIND } from "../weight/weightDocumentDefinition";

// UI icon metadata lives here (separate from headless `*DocumentDefinition.ts`
// projectors) so every document projector stays 100% React- and icon-free.
const documentTypeIconsByKind = new Map<StoredDocumentKind, ThemedIcon>([
  [APP_DEFAULT_DOCUMENT_KIND, NoteIcon],
  [CONTACT_DOCUMENT_KIND, AddressBookIcon],
  [DRIVER_LICENSE_DOCUMENT_KIND, IdentificationCardIcon],
  [CREDIT_CARD_DOCUMENT_KIND, CreditCardIcon],
  [PASSPORT_DOCUMENT_KIND, BookOpenUserIcon],
  [BIRTH_CERTIFICATE_DOCUMENT_KIND, CertificateIcon],
  [INSURANCE_POLICY_DOCUMENT_KIND, ShieldCheckIcon],
  [LICENSE_DOCUMENT_KIND, SealCheckIcon],
  [ENV_FILE_DOCUMENT_KIND, FileCodeIcon],
  [PASSCODE_DOCUMENT_KIND, KeyIcon],
  [BLOOD_PRESSURE_DOCUMENT_KIND, HeartbeatIcon],
  [EYEGLASS_PRESCRIPTION_DOCUMENT_KIND, EyeglassesIcon],
  [MEDICATION_DOCUMENT_KIND, PillIcon],
  [WEIGHT_DOCUMENT_KIND, CarrotIcon],
  [TODO_LIST_DOCUMENT_KIND, ListChecksIcon],
  [CALENDAR_DOCUMENT_KIND, CalendarIcon],
  [TOOL_DOCUMENT_KIND, WrenchIcon],
  [APPLIANCE_DOCUMENT_KIND, WashingMachineIcon],
  [VEHICLE_DOCUMENT_KIND, CarIcon],
  [JSON_FILE_DOCUMENT_KIND, BracketsCurlyIcon],
  [IMAGE_DOCUMENT_KIND, ImageIcon],
  [AUDIO_DOCUMENT_KIND, FileAudioIcon],
  [VIDEO_DOCUMENT_KIND, FileVideoIcon],
  [PDF_DOCUMENT_KIND, FilePdfIcon],
  [GENERIC_FILE_DOCUMENT_KIND, FileIcon],
]);

const avatarFallbackIconByKind = new Map<StoredDocumentKind, IconGlyph>([
  [CONTACT_DOCUMENT_KIND, UserIcon],
  [APPLIANCE_DOCUMENT_KIND, WashingMachineIcon],
  [TOOL_DOCUMENT_KIND, WrenchIcon],
  [VEHICLE_DOCUMENT_KIND, CarIcon],
]);

export function getDocumentTypeIconForKind(
  kind: StoredDocumentKind,
): ThemedIcon {
  return documentTypeIconsByKind.get(kind) ?? FileIcon;
}

export function getDocumentAvatarFallbackIcon(
  kind: StoredDocumentKind,
): IconGlyph {
  return avatarFallbackIconByKind.get(kind) ?? getDocumentTypeIconForKind(kind);
}
