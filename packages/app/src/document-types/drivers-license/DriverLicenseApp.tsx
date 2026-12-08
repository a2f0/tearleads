import { DRIVER_LICENSE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/drivers-license/driverLicenseDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { DriverLicense } from "./DriverLicense";

export const DriverLicenseDocumentApp = createDocumentTypeApp(
  DRIVER_LICENSE_DOCUMENT_KIND,
  DriverLicense,
);
