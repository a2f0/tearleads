import { expect, test } from "bun:test";
import { containerNode } from "./containerRules.testUtils";
import { resolveExplorerPrimaryOrganizationId } from "./primaryOrganization";

const personalRoot = containerNode({
  id: "personal-root",
  organizationId: "org-personal",
  parentId: null,
});
const workRoot = containerNode({
  id: "work-root",
  organizationId: "org-work",
  parentId: null,
});

/** The primary organization for a viewer who is working in `org-work`. */
function resolvePrimary(
  input: Omit<
    Parameters<typeof resolveExplorerPrimaryOrganizationId>[0],
    "currentOrganizationId"
  >,
) {
  return resolveExplorerPrimaryOrganizationId({
    currentOrganizationId: "org-work",
    ...input,
  });
}

test("explorer primary organization follows the personal root container", () => {
  expect(
    resolvePrimary({
      nodes: [personalRoot, workRoot],
      personalRootContainerId: "personal-root",
    }),
  ).toBe("org-personal");
});

test("explorer primary organization follows the first local organization summary", () => {
  expect(
    resolvePrimary({
      nodes: [workRoot, personalRoot],
      personalRootContainerId: "work-root",
      primaryLocalOrganizationId: "org-personal",
    }),
  ).toBe("org-personal");
});

test("explorer primary organization falls back to the active organization before personal root hydration", () => {
  expect(
    resolvePrimary({ nodes: [], personalRootContainerId: "personal-root" }),
  ).toBe("org-work");
});

test("explorer primary organization remains authoritative before its root hydrates", () => {
  expect(
    resolvePrimary({
      nodes: [workRoot],
      personalRootContainerId: "work-root",
      primaryLocalOrganizationId: "org-personal",
    }),
  ).toBe("org-personal");
});

test("explorer primary organization does not fall back after personal root hydration", () => {
  expect(
    resolvePrimary({
      nodes: [{ ...personalRoot, organizationId: "" }],
      personalRootContainerId: "personal-root",
    }),
  ).toBeNull();
});
