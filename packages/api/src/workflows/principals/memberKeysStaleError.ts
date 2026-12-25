import { PrincipalPolicyValidationError } from "@tearleads/crypto";

/** A new policy state wraps its key for keys that `userIds` no longer use. */
export class MemberKeysStaleError extends PrincipalPolicyValidationError {
  constructor(readonly userIds: readonly string[]) {
    super(
      "state_conflict",
      `Principal member envelope user key epoch is stale for ${userIds.join(", ")}`,
    );
  }
}
