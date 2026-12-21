import { KeyingVerificationError } from "@tearleads/crypto";

export class PendingPrincipalMutationError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Resolve the pending principal mutation or explicitly abandon its retry before submitting another",
      options,
    );
    this.name = "PendingPrincipalMutationError";
  }
}

export class PrincipalMutationOutcomeUnknownError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "A saved policy request may have committed; resolve its outcome or explicitly abandon its retry before another mutation",
      options,
    );
    this.name = "PrincipalMutationOutcomeUnknownError";
  }
}

export class GroupShareNameMismatchError extends KeyingVerificationError {
  constructor(message: string) {
    super("object_mismatch", message);
    this.name = "GroupShareNameMismatchError";
  }
}

export class UnreadablePrincipalMutationError extends Error {
  constructor(
    readonly recordId: string,
    readonly reason: "authentication" | "format",
  ) {
    super(
      reason === "authentication"
        ? "Saved principal mutation could not be authenticated"
        : "Saved principal mutation has an unsupported or invalid format",
    );
    this.name = "UnreadablePrincipalMutationError";
  }
}
