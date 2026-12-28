import { expect, test } from "bun:test";
import { hasValidMutationMethodPayload } from "./coLocatedRustEngineMutationValidators";

test("the next run of a deletion carries its continuation as text", () => {
  for (const command of [
    { containerId: "c-1", method: "purgeContainer" },
    { method: "emptyTrash", trashContainerId: "trash-1" },
  ]) {
    const accepts = (continuation: unknown) =>
      hasValidMutationMethodPayload(
        { ...command, continuation },
        command.method,
      );
    expect([undefined, "{}", 1, {}, null].map(accepts)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  }
});

test("purgeDocument validates optional expectedContainerId and expectedTrashId", () => {
  for (const field of ["expectedContainerId", "expectedTrashId"] as const) {
    const accepts = (value: unknown) =>
      hasValidMutationMethodPayload(
        { [field]: value, localId: "doc-1", method: "purgeDocument" },
        "purgeDocument",
      );
    expect([undefined, "ctr-1", "", null, 42].map(accepts)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  }
});
