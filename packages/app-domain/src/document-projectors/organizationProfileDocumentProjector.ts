import type { DocumentProjectorDefinition } from "@tearleads/client-sdk";
import { projectDocumentWithRust } from "../utils/rustDocumentProjector";

// Keep this stable wire value local: importing the organization workflow export
// through the SDK barrel creates a browser module-initialization cycle here.
const ORGANIZATION_PROFILE_DOCUMENT_KIND = "organization_profile";
const ORGANIZATION_PROFILE_FALLBACK_TITLE = "Organization Profile";

export const organizationProfileDocumentProjectorDefinition: DocumentProjectorDefinition =
  {
    kind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
    label: "organization profile",
    project: projectDocumentWithRust,
    untitledTitle: ORGANIZATION_PROFILE_FALLBACK_TITLE,
  };
