import { packageSourcePath } from "./dependencySourceRoots";
import type { Subsystem } from "./subsystemTypes";

const appDomain = packageSourcePath.appDomain;

/** The `packages/app-domain` rows of the subsystem manifest in `subsystems.ts`. */
export const appDomainSubsystems: readonly Subsystem[] = [
  {
    name: "Document Projectors",
    package: "appDomain",
    responsibility:
      "Headless client SQLite document projection schemas, SQL projection helpers, and app document projector definitions shared by the app and CLI.",
    seam: "@tearleads/app-domain/document-projectors/appDocumentProjectors",
    paths: [`${appDomain}/document-projectors/`],
  },
  {
    name: "Headless Document Definitions",
    package: "appDomain",
    responsibility:
      "React-free structured document definitions, field/attachment helpers, the passcode domain contract, and pinned Continuity dataset definitions and loaders.",
    seam: "@tearleads/app-domain/continuity; @tearleads/app-domain/passcode",
    paths: [`${appDomain}/document-types/`],
  },
  {
    name: "Seed Orchestration",
    package: "appDomain",
    responsibility:
      "Headless Continuity seeding workflows for accounts, folders, documents, and sync-refusal scenarios shared by the app and CLI.",
    seam: "@tearleads/app-domain/seed",
    paths: [`${appDomain}/providers/seed/`],
  },
  {
    name: "App Domain Containers & Profiles",
    package: "appDomain",
    responsibility:
      "System container definitions and provisioned container constants, document authority and identity-candidate queries, org roster/profile document helpers, and Rust view-model adapters.",
    seam: "@tearleads/app-domain/provisionedSystemContainers; @tearleads/app-domain/stores/systemContainers",
    paths: [
      `${appDomain}/host/`,
      `${appDomain}/stores/`,
      `${appDomain}/utils/`,
    ],
  },
];
