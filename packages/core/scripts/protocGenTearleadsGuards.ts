import {
  type DescExtension,
  type DescField,
  type DescFile,
  type DescMessage,
  getOption,
  ScalarType,
} from "@bufbuild/protobuf";

const REQUIRE_WELL_FORMED_OPTION = "tearleads.core.v1.require_well_formed";

export interface WellFormedGuard {
  readonly fieldLocalName: string;
  readonly label: string;
  readonly repeated: boolean;
}

export function findWellFormedExtension(
  files: readonly DescFile[],
): DescExtension | undefined {
  for (const file of files) {
    const extension = file.extensions.find(
      (candidate) => candidate.typeName === REQUIRE_WELL_FORMED_OPTION,
    );
    if (extension !== undefined) {
      return extension;
    }
  }
  return undefined;
}

function toWellFormedGuard(
  message: DescMessage,
  field: DescField,
): WellFormedGuard {
  const label = field.name.replaceAll("_", " ");
  if (field.fieldKind === "scalar" && field.scalar === ScalarType.STRING) {
    return { fieldLocalName: field.localName, label, repeated: false };
  }
  if (
    field.fieldKind === "list" &&
    field.listKind === "scalar" &&
    field.scalar === ScalarType.STRING
  ) {
    return { fieldLocalName: field.localName, label, repeated: true };
  }
  throw new Error(
    `Option ${REQUIRE_WELL_FORMED_OPTION} is only supported on string or repeated string fields (${message.typeName}.${field.name})`,
  );
}

function collectUnaryInputMessageNames(
  files: readonly DescFile[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const file of files) {
    for (const service of file.services) {
      for (const method of service.methods) {
        if (method.methodKind === "unary") {
          names.add(method.input.typeName);
        }
      }
    }
  }
  return names;
}

function validateMessageAnnotations(
  message: DescMessage,
  option: DescExtension,
  unaryInputNames: ReadonlySet<string>,
): void {
  for (const field of message.fields) {
    if (getOption(field, option) !== true) {
      continue;
    }
    if (!unaryInputNames.has(message.typeName)) {
      throw new Error(
        `Option ${REQUIRE_WELL_FORMED_OPTION} is only supported on direct fields of unary RPC request messages (${message.typeName}.${field.name})`,
      );
    }
    toWellFormedGuard(message, field);
  }
  for (const nested of message.nestedMessages) {
    validateMessageAnnotations(nested, option, unaryInputNames);
  }
}

/**
 * Validates every `[(require_well_formed) = true]` annotation across `files`
 * (including nested and non-request messages) so a security annotation can
 * never silently no-op.
 */
export function validateWellFormedAnnotations(
  files: readonly DescFile[],
  option: DescExtension | undefined,
): void {
  if (option === undefined) {
    return;
  }
  const unaryInputNames = collectUnaryInputMessageNames(files);
  for (const file of files) {
    for (const message of file.messages) {
      validateMessageAnnotations(message, option, unaryInputNames);
    }
  }
}

export function collectFileGuards(
  file: DescFile,
  option: DescExtension | undefined,
): ReadonlyMap<string, readonly WellFormedGuard[]> {
  const guardsByMethod = new Map<string, readonly WellFormedGuard[]>();
  if (option === undefined) {
    return guardsByMethod;
  }
  for (const service of file.services) {
    for (const method of service.methods) {
      const guards: WellFormedGuard[] = [];
      for (const field of method.input.fields) {
        if (getOption(field, option) === true) {
          guards.push(toWellFormedGuard(method.input, field));
        }
      }
      if (guards.length > 0) {
        guardsByMethod.set(`${service.typeName}/${method.name}`, guards);
      }
    }
  }
  return guardsByMethod;
}
