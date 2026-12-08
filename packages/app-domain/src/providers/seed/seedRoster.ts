import {
  type ContinuityGroup,
  continuityRosterActions,
  createGroupMembersSeed,
  seedRosterEntry,
} from "../../document-types/continuity/continuityRoster";
import { deriveSeedRecoveryKey, settleSeedStep } from "./seedAccount";
import type { SeedAccountHost } from "./seedAccountHost";
import type { SeedSession } from "./seedSession";

// HKDF's own salt keeps member keys apart from the container system slots,
// which the SDK derives (and publishes) as an HMAC keyed directly by the same
// signing key.
const MEMBER_KEY_SALT = "tearleads.continuity/member-recovery-key/v1";

/**
 * A group member's recovery key, derived from the owner's signing key and the
 * member's Continuity ID, so every run reaches the same member accounts and
 * no one else can derive them.
 */
export function memberRecoveryKey(
  ownerSigningPrivateKey: Uint8Array,
  contactId: string,
): string {
  return deriveSeedRecoveryKey(
    ownerSigningPrivateKey,
    MEMBER_KEY_SALT,
    contactId,
  );
}

/**
 * Creates the member's account unless it exists, then signs in as the member
 * to share the identity link the owner verifies before admitting them, as a
 * person would send theirs.
 */
async function memberIdentityLink(
  accounts: SeedAccountHost,
  recoveryKey: string,
): Promise<string> {
  await accounts.registerAccount(recoveryKey);
  // The link only carries the member's keys; its URL is never opened.
  return accounts.withSession(recoveryKey, ({ sdk }) =>
    sdk.userIdentities.createLink(accounts.identityLinkUrl),
  );
}

/**
 * Gives each group member an account, adds them to the signed-in owner's
 * roster with their contact names, and then to the group, creating the group
 * when the organization has none by that name. Idempotent: a rerun finds the
 * same accounts, entries, and groups and writes nothing new.
 */
export async function seedRoster(
  session: SeedSession,
  input: {
    /** Registers and signs in as each member. */
    readonly accounts: SeedAccountHost;
    readonly groups: readonly ContinuityGroup[];
    /** Called before each new member is provisioned. */
    readonly onMember?: ((name: string) => void) | undefined;
    readonly signingPrivateKey: Uint8Array;
  },
): Promise<{ readonly groups: number; readonly members: number }> {
  const { sdk, signal, tracer } = session;
  const actions = await continuityRosterActions(sdk);
  const userIds = new Map<string, string>();
  const admit = async (member: ContinuityGroup["members"][number]) => {
    const name = `${member.firstName} ${member.lastName}`;
    input.onMember?.(name);
    const link = await tracer.span(`provision ${member.contactId}`, () =>
      memberIdentityLink(
        input.accounts,
        memberRecoveryKey(input.signingPrivateKey, member.contactId),
      ),
    );
    const { userId } = await sdk.userIdentities.verifyLink(link);
    await tracer.span(`roster ${member.contactId}`, () =>
      settleSeedStep(
        () =>
          seedRosterEntry(actions, userId, {
            firstName: member.firstName,
            lastName: member.lastName,
          }),
        `Could not add ${name} to the roster.`,
        signal,
      ),
    );
    userIds.set(member.contactId, userId);
    return userId;
  };
  for (const group of input.groups) {
    const groupUserIds: string[] = [];
    for (const member of group.members) {
      groupUserIds.push(userIds.get(member.contactId) ?? (await admit(member)));
    }
    await tracer.span(`group ${group.name}`, () =>
      settleSeedStep(
        createGroupMembersSeed(actions, group.name, groupUserIds),
        `Could not add the members of ${group.name}.`,
        signal,
      ),
    );
  }
  // Each settle loop re-read the state it waited for; a failed request or a
  // logged SDK error means one of those reads may have been partial.
  session.assertNoFailures();
  return { groups: input.groups.length, members: userIds.size };
}
