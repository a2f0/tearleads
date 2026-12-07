import { computePrincipalStatePayloadCiphertextHash } from "../../principalState/principalState";
import { throwVerification } from "../core/shared";
import type { PrincipalPolicyBundle } from "./principalPolicyTypes";

/** The payload's ciphertext hashes to the state's signed commitment. */
export async function verifyPrincipalPolicyPayload(input: {
  readonly bundle: Pick<
    PrincipalPolicyBundle,
    "currentState" | "currentPayload"
  >;
}): Promise<void> {
  const { currentPayload, currentState } = input.bundle;
  // A payload that holds no text is refused as the core refuses one, and
  // not hashed as whatever the encoder makes of the value.
  const ciphertext: unknown = currentPayload?.ciphertext;
  if (typeof ciphertext !== "string") {
    throw new Error("principal policy payload ciphertext must be a string");
  }
  if (
    (await computePrincipalStatePayloadCiphertextHash(ciphertext)) !==
    currentState.payloadCiphertextHash
  ) {
    throwVerification(
      "hash_mismatch",
      "principal policy payload hash does not match current state",
    );
  }
}
