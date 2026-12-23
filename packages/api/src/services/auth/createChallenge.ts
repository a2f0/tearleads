import { users } from "@tearleads/api-shared/schema";
import { issueSignInChallenge } from "../../workflows/auth/signInChallenge";
import type { ApiServiceRuntime } from "../runtime";
import { signInKeyOwner } from "./signInKey";

interface CreateChallengeInput {
  fingerprint: string;
}

interface CreateChallengeResult {
  challenge: string;
}

type CreateChallengeErrorReason = "unknown_fingerprint";

export class CreateChallengeError extends Error {
  constructor(
    message: string,
    readonly reason: CreateChallengeErrorReason,
  ) {
    super(message);
  }
}

export async function createChallenge(
  runtime: ApiServiceRuntime,
  input: CreateChallengeInput,
): Promise<CreateChallengeResult> {
  // A sign-in key is a root signing key or an active device's (#3503).
  const [user] = await runtime.db
    .select({ id: users.id })
    .from(users)
    .where(signInKeyOwner(runtime.db, input.fingerprint))
    .limit(1);
  if (!user) {
    throw new CreateChallengeError(
      "Unknown fingerprint",
      "unknown_fingerprint",
    );
  }

  return {
    challenge: await issueSignInChallenge(
      runtime.keyValueStore,
      input.fingerprint,
    ),
  };
}
