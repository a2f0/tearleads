import { ORGANIZATION_PROFILE_DOCUMENT_KIND } from "../../../data/documents/documentConstants";

export { ORGANIZATION_PROFILE_DOCUMENT_KIND };
export const DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME = "Personal Org";

export function getOrganizationProfileDocumentLocalId(input: {
  readonly organizationId: string;
}): string {
  return `org-profile:${input.organizationId}`;
}

export function buildOrganizationProfileDocumentPatch(input: {
  readonly name: string;
}): Record<string, string | undefined> {
  return {
    name: input.name.trim(),
  };
}

export function readOrganizationProfileName(
  structuredFields: Readonly<Record<string, unknown>> | null | undefined,
): string | null {
  if (!structuredFields) {
    return null;
  }

  const value = Reflect.get(structuredFields, "name");

  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}
