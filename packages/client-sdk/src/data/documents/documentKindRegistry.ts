import {
  DEFAULT_DOCUMENT_KIND,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "./documentConstants";
import type {
  DocumentProjectorDefinition,
  DocumentProjectorRegistry,
  DocumentProjectorRegistryInput,
  StoredDocumentKind,
} from "./documentKindTypes";

function isStoredDocumentKind(value: unknown): value is StoredDocumentKind {
  return typeof value === "string" && value.trim().length > 0;
}

function humanizeDocumentKind(kind: StoredDocumentKind): string {
  const label = kind
    .trim()
    .split(/[\s_-]+/u)
    .filter((part) => part.length > 0)
    .join(" ")
    .toLowerCase();
  return label.length > 0 ? label : "document";
}

function deriveNoteTitle(text: string): string {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return "Untitled note";
}

export function createDocumentProjectorRegistry(
  definitions: ReadonlyArray<DocumentProjectorDefinition> = [],
): DocumentProjectorRegistry {
  const definitionsByKind = new Map<
    StoredDocumentKind,
    DocumentProjectorDefinition
  >();
  for (const definition of definitions) {
    if (!isStoredDocumentKind(definition.kind)) {
      throw new Error(
        "Document projector definitions require a non-empty kind.",
      );
    }

    definitionsByKind.set(definition.kind, definition);
  }

  const calendarDocumentKinds = Array.from(definitionsByKind.values())
    .filter((definition) => definition.hasCalendarItems === true)
    .map((definition) => definition.kind);

  const registry: DocumentProjectorRegistry = {
    getDefinition(kind) {
      return definitionsByKind.get(kind);
    },
    getCalendarDocumentKinds() {
      return calendarDocumentKinds;
    },
    getStoredDocumentTypeLabel(kind) {
      return definitionsByKind.get(kind)?.label ?? humanizeDocumentKind(kind);
    },
    getUntitledDocumentTitle(kind) {
      const definition = definitionsByKind.get(kind);
      if (definition?.untitledTitle) {
        return definition.untitledTitle;
      }

      if (kind === DEFAULT_DOCUMENT_KIND) {
        return "Untitled note";
      }

      // The SDK provisions this kind itself, so hosts that never register a
      // projector for it still get its stable title instead of the
      // humanized generic form.
      if (kind === ORGANIZATION_PROFILE_DOCUMENT_KIND) {
        return "Organization Profile";
      }

      return `Untitled ${registry.getStoredDocumentTypeLabel(kind)}`;
    },
  };

  return registry;
}

const defaultDocumentProjectorRegistry = createDocumentProjectorRegistry();

const documentProjectorRegistryCache = new WeakMap<
  ReadonlyArray<DocumentProjectorDefinition>,
  DocumentProjectorRegistry
>();

function isDocumentProjectorRegistry(
  input: DocumentProjectorRegistryInput,
): input is DocumentProjectorRegistry {
  return (
    "getUntitledDocumentTitle" in input &&
    typeof input.getUntitledDocumentTitle === "function"
  );
}

export function resolveDocumentProjectorRegistry(
  input: DocumentProjectorRegistryInput | null | undefined,
): DocumentProjectorRegistry {
  if (input == null) {
    return defaultDocumentProjectorRegistry;
  }

  if (isDocumentProjectorRegistry(input)) {
    return input;
  }

  const cached = documentProjectorRegistryCache.get(input);
  if (cached) {
    return cached;
  }

  const registry = createDocumentProjectorRegistry(input);
  documentProjectorRegistryCache.set(input, registry);
  return registry;
}

export function getUntitledDocumentTitle(
  kind: StoredDocumentKind,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): string {
  return resolveDocumentProjectorRegistry(registry).getUntitledDocumentTitle(
    kind,
  );
}

export function getStoredDocumentTypeLabel(
  kind: StoredDocumentKind,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): string {
  return resolveDocumentProjectorRegistry(registry).getStoredDocumentTypeLabel(
    kind,
  );
}

export function deriveStoredDocumentTitle(text: string): string {
  return deriveNoteTitle(text);
}
