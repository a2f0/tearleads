import { createTestUser } from "@tearleads/test-utils";
import { authenticate } from "../authenticate";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../keyingWriterProjectionKit";
import { addOrganizationMember } from "../organizations/organizationMembership";
import { registerUser } from "../registerUser";

export async function bootstrapOrganizationUsers(
  memberCount: number,
  options: { readonly authenticateMembers?: boolean } = {},
) {
  const owner = createTestUser();
  const members = Array.from({ length: memberCount }, () => createTestUser());
  await registerUser(owner);
  await authenticate(owner);
  for (const member of members) {
    await registerUser(member);
    if (options.authenticateMembers) {
      await authenticate(member);
    }
  }
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  for (const member of members) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }
  return { members, organizationId, owner, root };
}
