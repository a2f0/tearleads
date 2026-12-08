import type { DocumentProjectorDefinition } from "@tearleads/client-sdk";
import type { DocumentPhotoSlotCapability } from "./shared/documentPhotos";

export interface DocumentTypeAppProps {
  containerId?: string | null;
  documentId?: string | null;
  initialEditing?: boolean | undefined;
  localId?: string;
  // Forces the rendered document read-only regardless of write access — set by a
  // host that opened a trashed object. Forwarded to DocumentsProvider, which
  // folds it into canWrite/canAttach so every editor and edit affordance is
  // read-only or hidden.
  readOnly?: boolean | undefined;
}

/**
 * UI-framework-free document projector definition shared by headless hosts
 * (CLI, tests, Rust ViewModel projections) and the React app registry. Icon
 * glyphs and React components are attached separately in `registry.ts`.
 */
export interface AppDocumentProjectorDefinition
  extends DocumentProjectorDefinition {
  photos?: DocumentPhotoSlotCapability | undefined;
  createLabel: string;
}
