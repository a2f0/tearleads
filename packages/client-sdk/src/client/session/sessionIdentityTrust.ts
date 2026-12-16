import { KeyingVerificationError } from "@tearleads/crypto";

/** Successful auth and fingerprint-bound host restores establish this binding. */
export class SessionIdentityAcknowledgments {
  private readonly userIdsByFingerprint = new Map<string, string>();

  assertMatches(userId: string, fingerprint: string): void {
    const acknowledgedUserId = this.userIdsByFingerprint.get(fingerprint);
    if (acknowledgedUserId && acknowledgedUserId !== userId) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Login user ID differs from the acknowledged identity",
      );
    }
  }

  /** True only for a user ID the server acknowledged for this fingerprint. */
  isAcknowledged(
    userId: string | null | undefined,
    fingerprint: string | null,
  ): boolean {
    return (
      !!userId &&
      !!fingerprint &&
      this.userIdsByFingerprint.get(fingerprint) === userId
    );
  }

  remember(
    userId: string | null | undefined,
    fingerprint: string | null,
  ): void {
    if (!userId || !fingerprint) return;
    this.assertMatches(userId, fingerprint);
    this.userIdsByFingerprint.set(fingerprint, userId);
  }
}

/** Registration made no server request; try login with the bound identity. */
export interface SessionRegistrationRefusal {
  readonly status: "identity-already-bound";
  readonly userId: string;
}
