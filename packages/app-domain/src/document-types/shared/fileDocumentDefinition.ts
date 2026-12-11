import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export function createFileDocumentType(config: {
  createLabel: string;
  kind: StoredDocumentKind;
  label: string;
  searchAliases?: ReadonlyArray<string> | undefined;
  untitledTitle: string;
}): AppDocumentProjectorDefinition {
  return {
    createLabel: config.createLabel,
    kind: config.kind,
    label: config.label,
    project: projectDocumentWithRust,
    ...(config.searchAliases ? { searchAliases: config.searchAliases } : {}),
    untitledTitle: config.untitledTitle,
  };
}
