import { expect, test } from "bun:test";
import { computeContainerDirectGrantRoot } from "./containerAccessState";

// P18 (#2903): the organization directory keeps its key across writes, and a
// rotation back to an old key is accepted, only because nothing encrypts to
// an organization principal's key. A container grant naming an organization
// would change that; restore rotation-on-write or a no-reuse rule first.
test("a container grant cannot name an organization principal", async () => {
  const grant = (subjectType: string) =>
    [
      { accessLevel: "read", subjectId: crypto.randomUUID(), subjectType },
    ] as Parameters<typeof computeContainerDirectGrantRoot>[0];
  for (const subjectType of ["group", "user"])
    expect(await computeContainerDirectGrantRoot(grant(subjectType))).toMatch(
      /^[0-9a-f]{64}$/,
    );
  await expect(
    computeContainerDirectGrantRoot(grant("organization")),
  ).rejects.toThrow("container direct grant.subjectType is unsupported");
});
