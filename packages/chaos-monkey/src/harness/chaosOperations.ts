/**
 * What each operation of a chaos run names, apart from its kind. Names, not ids:
 * every run makes new ids, and a replay has to mean the same in all of them.
 */
const OPERATION_FIELDS = {
  addToGroup: ["group", "user"],
  corruptNewestUpdate: ["document"],
  createDocument: ["document", "folder", "line"],
  createFolder: ["folder", "parent"],
  createGroup: ["group"],
  dropRealtimeHub: ["device"],
  editDocument: ["device", "document", "line"],
  linkDocument: ["document", "folder"],
  newDevice: ["user"],
  removeFromGroup: ["group", "user"],
  restartDevice: ["device"],
  restoreLostEdit: ["document", "lostLine", "resentLine"],
  revokeGroup: ["folder", "group"],
  revokeUser: ["folder", "user"],
  rotateCursorKey: [],
  shareWithGroup: ["folder", "group", "level"],
  shareWithUser: ["folder", "user"],
  unlinkDocument: ["document", "folder"],
  verify: [],
  wipeKeyValueStore: [],
} as const;

export type OperationKind = keyof typeof OPERATION_FIELDS;

export type OperationOf<Kind extends OperationKind> = {
  readonly [Field in (typeof OPERATION_FIELDS)[Kind][number]]: Field extends "level"
    ? "read" | "write"
    : string;
} & { readonly kind: Kind };

/** One step of a chaos run, as data that can be saved and applied again. */
export type ChaosOperation = {
  [Kind in OperationKind]: OperationOf<Kind>;
}[OperationKind];

export function describeOperation(operation: ChaosOperation): string {
  const values = OPERATION_FIELDS[operation.kind].map((field) =>
    String(Reflect.get(operation, field)).trim(),
  );
  return `${operation.kind}(${values.join(", ")})`;
}

function isOperationKind(kind: unknown): kind is OperationKind {
  return typeof kind === "string" && Object.hasOwn(OPERATION_FIELDS, kind);
}

function isOperation(value: unknown): value is ChaosOperation {
  if (typeof value !== "object" || value === null) return false;
  const field = (name: string): unknown => Reflect.get(value, name);
  const kind = field("kind");
  if (!isOperationKind(kind)) return false;
  const expected: readonly string[] = OPERATION_FIELDS[kind];
  return (
    Object.keys(value).length === expected.length + 1 &&
    expected.every((name) => typeof field(name) === "string") &&
    (kind !== "shareWithGroup" ||
      ["read", "write"].includes(String(field("level"))))
  );
}

/** Reads saved operations, and refuses one that no run could have saved. */
export function parseOperations(value: unknown): readonly ChaosOperation[] {
  if (!Array.isArray(value)) throw new Error("A replay lists its operations");
  return value.map((operation: unknown, index) => {
    if (isOperation(operation)) return operation;
    throw new Error(
      `Operation ${index + 1} is not one a chaos run knows: ${JSON.stringify(operation)}`,
    );
  });
}
