import { normalizeDocumentCalendarProjection } from "./documentCalendarProjection";
import {
  DEFAULT_DOCUMENT_KIND,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "./documentConstants";
import type {
  DocumentFieldValidationIssue,
  DocumentProjection,
  DocumentProjectorDefinition,
  DocumentProjectorInput,
  DocumentProjectorRegistry,
  DocumentProjectorRegistryInput,
  StoredDocumentKind,
  StoredDocumentState,
  ValidatedDocumentFields,
} from "./documentKindTypes";
import {
  capDocumentSearchProjection,
  DOCUMENT_SEARCH_MAX_TYPE_CHARS,
  extractDefaultDocumentSearchProjection,
  joinDocumentSearchParts,
} from "./documentSearchProjection";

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

function readStringDocumentField(
  source: Readonly<Record<string, unknown>>,
  field: string,
  issues: DocumentFieldValidationIssue[],
): string {
  const value = source[field];
  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  issues.push({
    field,
    message: "Expected a string value.",
    value,
  });
  return "";
}

function readGenericStructuredFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<Record<string, string>> {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields: Record<string, string> = {};

  for (const field of Object.keys(source)) {
    fields[field] = readStringDocumentField(source, field, issues);
  }

  return { fields, issues };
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

function projectDefaultDocumentState(
  input: DocumentProjectorInput,
  registry: DocumentProjectorRegistry,
): StoredDocumentState {
  if (input.documentKind === DEFAULT_DOCUMENT_KIND) {
    return {
      avatarSlotId: undefined,
      documentKind: DEFAULT_DOCUMENT_KIND,
      fieldValidationIssues: [],
      structuredFields: {},
      text: input.text,
      title: deriveNoteTitle(input.text),
    };
  }

  const validated = readGenericStructuredFieldsFromRecord(
    input.structuredFields,
  );
  return {
    avatarSlotId: undefined,
    documentKind: input.documentKind,
    fieldValidationIssues: validated.issues,
    structuredFields: { ...validated.fields },
    text: input.text,
    title: registry.getUntitledDocumentTitle(input.documentKind),
  };
}

function createStoredDocumentState(
  input: DocumentProjectorInput,
  projection: DocumentProjection,
): StoredDocumentState {
  return {
    avatarSlotId: projection.avatarSlotId,
    documentKind: input.documentKind,
    fieldValidationIssues: [...projection.fieldValidationIssues],
    structuredFields: { ...projection.structuredFields },
    text: input.text,
    title: projection.title,
  };
}

function extractDocumentSearchProjectionForRegistry(
  input: Parameters<
    DocumentProjectorRegistry["extractStoredDocumentSearchProjection"]
  >[0],
  definition: DocumentProjectorDefinition | undefined,
  registry: DocumentProjectorRegistry,
) {
  const typeText = joinDocumentSearchParts(
    [
      registry.getStoredDocumentTypeLabel(input.documentKind),
      ...(definition?.searchAliases ?? []),
    ],
    DOCUMENT_SEARCH_MAX_TYPE_CHARS,
  );
  if (definition?.extractSearchText) {
    return capDocumentSearchProjection({
      ...definition.extractSearchText(input),
      typeText,
    });
  }

  return {
    ...extractDefaultDocumentSearchProjection(input),
    typeText,
  };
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
    .filter((definition) => definition.extractCalendarItems !== undefined)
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
    extractStoredDocumentCalendarProjection(input) {
      const definition = definitionsByKind.get(input.documentKind);
      if (!definition?.extractCalendarItems) {
        return null;
      }
      const extracted = definition.extractCalendarItems(input);
      if (!extracted) {
        return null;
      }
      return normalizeDocumentCalendarProjection(extracted);
    },
    extractStoredDocumentSearchProjection(input) {
      return extractDocumentSearchProjectionForRegistry(
        input,
        definitionsByKind.get(input.documentKind),
        registry,
      );
    },
    projectStoredDocumentState(input) {
      const definition = definitionsByKind.get(input.documentKind);
      if (definition?.project) {
        return createStoredDocumentState(input, definition.project(input));
      }

      return projectDefaultDocumentState(input, registry);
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
    "projectStoredDocumentState" in input &&
    typeof input.projectStoredDocumentState === "function"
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

export function projectStoredDocumentState(
  input: DocumentProjectorInput,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): StoredDocumentState {
  return resolveDocumentProjectorRegistry(registry).projectStoredDocumentState(
    input,
  );
}
