import { packageSourcePath } from "./dependencySourceRoots";
import { definePackageSubsystems, type Subsystem } from "./subsystemTypes";

/** The `packages/app-domain` rows of the subsystem manifest in `subsystems.ts`. */
export const appDomainSubsystems: readonly Subsystem[] =
  definePackageSubsystems("appDomain", packageSourcePath.appDomain, [
    [
      "Document Projectors",
      "Headless client SQLite document projection schemas, SQL projection helpers, and app document projector definitions below the app.",
      "@tearleads/app-domain/document-projectors/appDocumentProjectors",
      ["document-projectors/"],
    ],
    [
      "Headless Document Definitions",
      "React-free structured document definitions, field/attachment helpers, the passcode domain contract, and pinned Continuity dataset definitions and loaders.",
      "@tearleads/app-domain/continuity; @tearleads/app-domain/passcode",
      ["document-types/"],
    ],
    [
      "Seed Orchestration",
      "Headless Continuity seeding workflows for accounts, folders, documents, and sync-refusal scenarios below the app.",
      "@tearleads/app-domain/seed",
      ["providers/seed/"],
    ],
    [
      "App Domain Containers & Profiles",
      "System container definitions and provisioned container constants, document authority and identity-candidate queries, org roster/profile document helpers, and Rust view-model adapters.",
      "@tearleads/app-domain/provisionedSystemContainers; @tearleads/app-domain/stores/systemContainers",
      ["host/", "stores/", "utils/"],
    ],
  ]);
