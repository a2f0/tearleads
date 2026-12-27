import { z } from "zod";
import { TwoFactorLoginCodeSchema } from "./twoFactor";

/**
 * Confirmation payload for `DELETE /auth/account`. Two-factor is required
 * whenever the account has two-factor authentication turned on (remembered
 * devices never bypass destructive account deletion), and
 * `acknowledgeActiveNativeSubscription` must be `true` when the personal
 * organization has an active App Store or Google Play subscription.
 */
export const DeleteAccountRequestSchema = z.strictObject({
  acknowledgeActiveNativeSubscription: z.boolean().optional(),
  twoFactor: TwoFactorLoginCodeSchema.optional(),
});

export type DeleteAccountRequest = z.infer<typeof DeleteAccountRequestSchema>;

export function isDeleteAccountRequest(
  value: unknown,
): value is DeleteAccountRequest {
  return DeleteAccountRequestSchema.safeParse(value).success;
}
