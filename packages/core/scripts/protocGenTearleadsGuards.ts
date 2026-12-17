import {
  type DescExtension,
  type DescField,
  type DescFile,
  type DescMessage,
  getOption,
  ScalarType,
} from "@bufbuild/protobuf";

const REQUIRE_WELL_FORMED_OPTION = "tearleads.core.v1.require_well_formed";
const ZEROIZE_OPTION = "tearleads.core.v1.zeroize";

export interface GuardPathSegment {
  readonly fieldLocalName: string;
  readonly repeated: boolean;
}

export interface WellFormedGuard {
  readonly path: readonly GuardPathSegment[];
  readonly label: string;
}

function findExtension(
  files: readonly DescFile[],
  typeName: string,
): DescExtension | undefined {
  for (const file of files) {
    const extension = file.extensions.find(
      (candidate) => candidate.typeName === typeName,
    );
    if (extension !== undefined) {
      return extension;
    }
  }
  return undefined;
}

export function findWellFormedExtension(
  files: readonly DescFile[],
): DescExtension | undefined {
  return findExtension(files, REQUIRE_WELL_FORMED_OPTION);
}

export function findZeroizeExtension(
  files: readonly DescFile[],
): DescExtension | undefined {
  return findExtension(files, ZEROIZE_OPTION);
}

function isZeroizableScalar(scalar: ScalarType): boolean {
  return scalar === ScalarType.STRING || scalar === ScalarType.BYTES;
}

// Keep supported field kinds and error wording in sync with
// `packages/core/crates/tearleads-proto/build_zeroize.rs`.
function isSupportedZeroizeField(field: DescField): boolean {
  if (field.fieldKind === "scalar") {
    return isZeroizableScalar(field.scalar);
  }
  if (field.fieldKind === "list" && field.listKind === "scalar") {
    return isZeroizableScalar(field.scalar);
  }
  if (field.fieldKind === "map" && field.mapKind === "scalar") {
    return isZeroizableScalar(field.scalar);
  }
  return false;
}

function validateMessageZeroizeAnnotations(
  message: DescMessage,
  option: DescExtension,
): void {
  for (const field of message.fields) {
    if (getOption(field, option) !== true) {
      continue;
    }
    if (!isSupportedZeroizeField(field)) {
      throw new Error(
        `Option ${ZEROIZE_OPTION} is only supported on string, bytes, or map<K, string|bytes> fields (${message.typeName}.${field.name})`,
      );
    }
  }
  for (const nested of message.nestedMessages) {
    validateMessageZeroizeAnnotations(nested, option);
  }
}

/**
 * Validates every `[(zeroize) = true]` annotation across `files` (including
 * nested messages) so a secret-zeroization annotation can never silently no-op
 * on unsupported field types.
 */
export function validateZeroizeAnnotations(
  files: readonly DescFile[],
  option: DescExtension | undefined,
): void {
  if (option === undefined) {
    return;
  }
  for (const file of files) {
    for (const message of file.messages) {
      validateMessageZeroizeAnnotations(message, option);
    }
  }
}

function toWellFormedLeafSegment(
  message: DescMessage,
  field: DescField,
): GuardPathSegment {
  if (field.fieldKind === "scalar" && field.scalar === ScalarType.STRING) {
    return { fieldLocalName: field.localName, repeated: false };
  }
  if (
    field.fieldKind === "list" &&
    field.listKind === "scalar" &&
    field.scalar === ScalarType.STRING
  ) {
    return { fieldLocalName: field.localName, repeated: true };
  }
  throw new Error(
    `Option ${REQUIRE_WELL_FORMED_OPTION} is only supported on string or repeated string fields (${message.typeName}.${field.name})`,
  );
}

function childMessageForField(field: DescField): {
  readonly message: DescMessage;
  readonly repeated: boolean;
} | null {
  if (field.oneof !== undefined) {
    return null;
  }
  if (field.fieldKind === "message") {
    return { message: field.message, repeated: false };
  }
  if (field.fieldKind === "list" && field.listKind === "message") {
    return { message: field.message, repeated: true };
  }
  return null;
}

function anyChildMessageForField(field: DescField): DescMessage | null {
  if (field.fieldKind === "message") {
    return field.message;
  }
  if (field.fieldKind === "list" && field.listKind === "message") {
    return field.message;
  }
  if (field.fieldKind === "map" && field.mapKind === "message") {
    return field.message;
  }
  return null;
}

function collectReachableUnaryInputNames(
  files: readonly DescFile[],
): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (message: DescMessage): void => {
    if (names.has(message.typeName)) {
      return;
    }
    names.add(message.typeName);
    for (const field of message.fields) {
      const child = childMessageForField(field);
      if (child !== null) {
        visit(child.message);
      }
    }
  };
  for (const file of files) {
    for (const service of file.services) {
      for (const method of service.methods) {
        if (method.methodKind === "unary") {
          visit(method.input);
        }
      }
    }
  }
  return names;
}

function messageSubtreeHasWellFormedOption(
  message: DescMessage,
  option: DescExtension,
  visited: Set<string>,
): boolean {
  if (visited.has(message.typeName)) {
    return false;
  }
  visited.add(message.typeName);
  for (const field of message.fields) {
    if (getOption(field, option) === true) {
      return true;
    }
    const childMessage = anyChildMessageForField(field);
    if (
      childMessage !== null &&
      messageSubtreeHasWellFormedOption(childMessage, option, visited)
    ) {
      return true;
    }
  }
  return false;
}

function validateMessageAnnotations(
  message: DescMessage,
  option: DescExtension,
  reachableInputNames: ReadonlySet<string>,
): void {
  for (const field of message.fields) {
    if (getOption(field, option) !== true) {
      continue;
    }
    if (!reachableInputNames.has(message.typeName)) {
      throw new Error(
        `Option ${REQUIRE_WELL_FORMED_OPTION} is only supported on unary RPC request messages and nested non-map, non-oneof request messages (${message.typeName}.${field.name})`,
      );
    }
    if (field.oneof !== undefined) {
      throw new Error(
        `Option ${REQUIRE_WELL_FORMED_OPTION} is not supported on oneof field ${message.typeName}.${field.name}`,
      );
    }
    toWellFormedLeafSegment(message, field);
  }
  for (const nested of message.nestedMessages) {
    validateMessageAnnotations(nested, option, reachableInputNames);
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
  const reachableInputNames = collectReachableUnaryInputNames(files);
  for (const file of files) {
    for (const message of file.messages) {
      validateMessageAnnotations(message, option, reachableInputNames);
    }
  }
}

function rejectUnsupportedGuardContainer(
  message: DescMessage,
  field: DescField,
  option: DescExtension,
): boolean {
  if (field.fieldKind === "map" && field.mapKind === "message") {
    if (messageSubtreeHasWellFormedOption(field.message, option, new Set())) {
      throw new Error(
        `Map field ${message.typeName}.${field.name} references message ${field.message.typeName} with ${REQUIRE_WELL_FORMED_OPTION}, which is not supported`,
      );
    }
    return true;
  }
  if (field.oneof !== undefined) {
    if (
      field.fieldKind === "message" &&
      messageSubtreeHasWellFormedOption(field.message, option, new Set())
    ) {
      throw new Error(
        `Oneof field ${message.typeName}.${field.name} references message ${field.message.typeName} with ${REQUIRE_WELL_FORMED_OPTION}, which is not supported`,
      );
    }
    return true;
  }
  return false;
}

function collectGuardsForMessage(
  message: DescMessage,
  option: DescExtension,
  prefixPath: readonly GuardPathSegment[],
  prefixLabels: readonly string[],
  ancestors: ReadonlySet<string>,
  out: WellFormedGuard[],
): void {
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(message.typeName);

  for (const field of message.fields) {
    const fieldLabel = field.name.replaceAll("_", " ");
    const nextLabels = [...prefixLabels, fieldLabel];
    if (getOption(field, option) === true) {
      out.push({
        label: nextLabels.join("."),
        path: [...prefixPath, toWellFormedLeafSegment(message, field)],
      });
      continue;
    }
    if (rejectUnsupportedGuardContainer(message, field, option)) {
      continue;
    }
    const child = childMessageForField(field);
    if (child === null) {
      continue;
    }
    if (nextAncestors.has(child.message.typeName)) {
      if (messageSubtreeHasWellFormedOption(child.message, option, new Set())) {
        throw new Error(
          `Recursive message ${child.message.typeName} cannot use ${REQUIRE_WELL_FORMED_OPTION}`,
        );
      }
      continue;
    }
    collectGuardsForMessage(
      child.message,
      option,
      [
        ...prefixPath,
        { fieldLocalName: field.localName, repeated: child.repeated },
      ],
      nextLabels,
      nextAncestors,
      out,
    );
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
      collectGuardsForMessage(method.input, option, [], [], new Set(), guards);
      if (guards.length > 0) {
        guardsByMethod.set(`${service.typeName}/${method.name}`, guards);
      }
    }
  }
  return guardsByMethod;
}
